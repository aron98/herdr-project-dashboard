/** The way back from a switch (spec §4.6), and the state file the start script reads. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "../store/git.ts";
import type { Migration } from "../store/migrate.ts";
import { rollbackBranch } from "../store/rollback.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import {
  readUpdateState,
  type SwitchRecord,
  switchId,
  unfinishedSwitch,
  writeUpdateState,
} from "./state.ts";
import { cleanReason, keepSwitched, switchBack } from "./switch-back.ts";

const AT = "2026-12-10T08:00:00.000Z";
const ID = switchId("0.13.0", "0.14.0", AT);
let home: string;
let data: string;
let stateFile: string;

beforeEach(async () => {
  home = await tempDir();
  data = join(home, "data");
  stateFile = join(home, "state", "update.json");
  await mkdir(join(data, "projects"), { recursive: true });
});
afterEach(() => removeDir(home));

const log = () => {};

async function record(head: string | null): Promise<void> {
  await writeUpdateState(stateFile, {
    failed: [],
    items: [],
    previous: "0.13.0",
    switch: { id: ID, from: "0.13.0", to: "0.14.0", at: AT, data_dir: data, head },
    switching: ID,
    kept_for_later: { a: 1 },
  });
}

const back = (options: Partial<Parameters<typeof switchBack>[0]> = {}) =>
  switchBack({ stateFile, version: "0.13.0", id: ID, reason: "boom", ran: true, log, ...options });

/** A step that changes a tracked file and one under `runtime/`. */
function step(from: number): Migration {
  return {
    from,
    name: `step ${from}`,
    run: async ({ folder, keepRuntimeFile }) => {
      await writeFile(join(folder.root, "projects/note.md"), `format ${from + 1}\n`);
      await keepRuntimeFile("runs.jsonl");
      await writeFile(join(folder.runtime, "runs.jsonl"), `format ${from + 1}\n`);
    },
  };
}

async function open(newest: number): Promise<void> {
  const migrations = Array.from({ length: newest - 1 }, (_, i) => step(i + 1));
  const store = await Store.open({
    dataDir: data,
    watch: false,
    dataFormat: { newest, migrations },
  });
  await store.close();
}

const head = async () => (await git(data, ["rev-parse", "HEAD"])).trim();

describe("switch back", () => {
  test("marks the version failed, raises the item and ends the switch", async () => {
    await open(1);
    await record(await head());
    await back({ reason: "\u001b[31mboard-engine: no\u001b[0m\r\n\n  bind refused \n" });
    const state = await readUpdateState(stateFile, log);
    const reason = "board-engine: no | bind refused";
    expect(unfinishedSwitch(state)).toBeUndefined();
    expect(state).toMatchObject({
      last: { result: "rolled_back", from: "0.13.0", to: "0.14.0", reason },
      failed: [{ version: "0.14.0", reason, rolled_back: true }],
      items: [{ kind: "update_failed", version: "0.14.0" }],
      kept_for_later: { a: 1 },
    });
    expect(state.previous).toBeUndefined();
    expect((await stat(stateFile)).mode & 0o777).toBe(0o600);
  });

  test("restores a folder that several steps migrated, runtime files included", async () => {
    await writeFile(join(data, "projects/note.md"), "format 1\n");
    await open(1);
    await writeFile(join(data, "runtime/runs.jsonl"), "format 1\n");
    const before = await head();
    await record(before);
    await open(3);
    expect(await readFile(join(data, "projects/note.md"), "utf8")).toBe("format 3\n");
    const message = await back({ dataFormat: 1 });
    const branch = rollbackBranch("0.14.0");
    expect(message).toContain(branch);
    expect(await readFile(join(data, "projects/note.md"), "utf8")).toBe("format 1\n");
    expect(await readFile(join(data, "runtime/runs.jsonl"), "utf8")).toBe("format 1\n");
    expect(await git(data, ["show", `${branch}:projects/note.md`])).toBe("format 3\n");
    expect(await git(data, ["status", "--porcelain"])).toBe("");
    // The previous engine opens it.
    await open(1);
  });

  describe("hand edits made after the migration", () => {
    const branch = rollbackBranch("0.14.0");
    const file = (name: string) => join(data, "projects", name);
    const text = (name: string) => readFile(file(name), "utf8").catch(() => undefined);

    /** A folder migrated from `before`; resolves with the new engine's store, still open. */
    async function migrated(): Promise<Store> {
      await writeFile(file("note.md"), "format 1\n");
      await writeFile(file("mine.md"), "mine\n");
      await writeFile(file("gone.md"), "gone\n");
      await open(1);
      await record(await head());
      return Store.open({
        dataDir: data,
        watch: false,
        dataFormat: { newest: 2, migrations: [step(1)] },
      });
    }

    test("are carried back where the migration left the file alone, else named", async () => {
      const store = await migrated();
      await writeFile(file("mine.md"), "edited\n");
      await writeFile(file("new.md"), "new\n");
      await rm(file("gone.md"));
      await writeFile(file("note.md"), "format 2, edited\n");
      await store.close();

      const message = await back({ dataFormat: 1 });
      expect(await text("mine.md")).toBe("edited\n");
      expect(await text("new.md")).toBe("new\n");
      expect(await text("gone.md")).toBeUndefined();
      // Of the new format: the previous engine couldn't read it.
      expect(await text("note.md")).toBe("format 1\n");
      expect(await git(data, ["show", `${branch}:projects/note.md`])).toBe("format 2, edited\n");
      expect(message).toContain(
        "edited by hand while v0.14.0 ran, and carried back: projects/gone.md, projects/mine.md, projects/new.md",
      );
      expect(message).toContain("not carried back (find it on that branch): projects/note.md");
      const state = await readUpdateState(stateFile, log);
      expect(message).toEndWith(state.last?.reason as string);
      expect(state.items[0]?.reason).toContain("projects/note.md");
      expect(await git(data, ["status", "--porcelain"])).toBe("");
      expect(await git(data, ["log", "-1", "--format=%b"])).toContain("projects/mine.md: manual");
    });

    test("in a form this version can't read are only named, whether new or edited", async () => {
      const folder = join(data, "projects/dash");
      const ticket = (fields: string) =>
        `---\nkey: DASH-1\ntype: task\ntitle: T\n${fields}\ncreated: 2026-12-01T10:00:00Z\nupdated: 2026-12-01T10:00:00Z\n---\nDo it.\n`;
      await mkdir(join(folder, "tickets"), { recursive: true });
      const project =
        'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n';
      await writeFile(join(folder, "project.toml"), project);
      const store = await migrated();
      // The migration touched none of these.
      const newer = ticket("state: { id: todo }");
      await writeFile(join(folder, "tickets/DASH-1.md"), newer);
      await writeFile(
        join(folder, "tickets/DASH-2.md"),
        ticket("status: todo").replace("DASH-1", "DASH-2"),
      );
      await writeFile(join(folder, "project.toml"), `${project}[key]\nprefix = "DASH"\n`);
      await store.close();

      const message = await back({ dataFormat: 1 });
      expect(message).toContain("carried back: projects/dash/tickets/DASH-2.md;");
      const named =
        "not carried back (find it on that branch): projects/dash/project.toml, projects/dash/tickets/DASH-1.md";
      expect(message).toContain(named);
      const state = await readUpdateState(stateFile, log);
      expect(state.items[0]?.reason).toContain(named);
      expect(await stat(join(folder, "tickets/DASH-1.md")).catch(() => undefined)).toBeUndefined();
      expect(await readFile(join(folder, "project.toml"), "utf8")).toBe(project);
      expect(await git(data, ["show", `${branch}:projects/dash/tickets/DASH-1.md`])).toBe(newer);
    });

    test("that nobody committed are only named: it isn't known whose they are", async () => {
      await (await migrated()).close();
      await writeFile(file("mine.md"), "edited\n");
      const message = await back({ dataFormat: 1 });
      expect(await text("mine.md")).toBe("mine\n");
      expect(await git(data, ["show", `${branch}:projects/mine.md`])).toBe("edited\n");
      expect(message).toContain("not carried back (find it on that branch): projects/mine.md");
    });

    test("stay, and are named again, when the way back was cut short after them", async () => {
      const store = await migrated();
      await writeFile(file("mine.md"), "edited\n");
      await store.close();
      const before = await readFile(stateFile, "utf8");
      const message = await back({ dataFormat: 1 });
      const at = await head();
      await writeFile(stateFile, before);
      await writeFile(file("new.md"), "made since\n");
      expect(await back({ dataFormat: 1 })).toBe(message);
      expect(await head()).toBe(at);
      expect(await text("mine.md")).toBe("edited\n");
      expect(await text("new.md")).toBe("made since\n");
    });
  });

  describe("a version that never ran isn't marked failed", () => {
    test("after a power cut before the binaries were swapped", async () => {
      await open(1);
      await record(await head());
      const message = await back({ ran: false, reason: "the update was cut short" });
      expect(message).toBe("the switch to v0.14.0 didn't happen; v0.13.0 goes on");
      const state = await readUpdateState(stateFile, log);
      expect(unfinishedSwitch(state)).toBeUndefined();
      expect(state.failed).toEqual([]);
      expect(state.last).toMatchObject({ result: "refused", reason: "the update was cut short" });
      expect(state.items.map((item) => item.reason)).toEqual([
        "the switch to v0.14.0 didn't happen: the update was cut short",
      ]);
    });

    test("after an undo that couldn't put the binary back, whose reason stays", async () => {
      await open(1);
      await record(await head());
      const undone = await readUpdateState(stateFile, log);
      const last = {
        result: "refused" as const,
        from: "0.13.0",
        to: "0.14.0",
        at: "2026-12-10T08:01:00.000Z",
        reason: "herdr-core is gone",
      };
      await writeUpdateState(stateFile, { ...undone, last });
      await back({ ran: false, reason: "the update was cut short" });
      const state = await readUpdateState(stateFile, log);
      expect(unfinishedSwitch(state)).toBeUndefined();
      expect(state).toMatchObject({ failed: [], items: [], last });
    });

    test("but one that recorded that it started, or migrated the folder, is", async () => {
      await open(1);
      await record(await head());
      const state = await readUpdateState(stateFile, log);
      const switched = { ...(state.switch as SwitchRecord), ran: true };
      await writeUpdateState(stateFile, { ...state, switch: switched });
      await back({ ran: false });
      expect((await readUpdateState(stateFile, log)).failed).toHaveLength(1);

      await record(await head());
      await open(2);
      await back({ ran: false, dataFormat: 1 });
      expect((await readUpdateState(stateFile, log)).failed).toHaveLength(1);
    });
  });

  test("refuses another switch's id, and a binary the switch didn't begin from", async () => {
    await open(1);
    await record(null);
    await expect(back({ id: "x" })).rejects.toThrow("no switch");
    await expect(back({ version: "0.14.0" })).rejects.toThrow("not v0.13.0");
    expect(unfinishedSwitch(await readUpdateState(stateFile, log))?.id).toBe(ID);
  });

  test("does nothing for a switch the engine undid itself", async () => {
    await open(1);
    await record(await head());
    await keepSwitched(stateFile, log);
    const before = await readFile(stateFile, "utf8");
    expect(await back()).toContain("already undone");
    expect(await readFile(stateFile, "utf8")).toBe(before);
  });

  test("a folder it can't restore leaves the switch unfinished", async () => {
    await open(3);
    await record(await head());
    await expect(back({ dataFormat: 1 })).rejects.toThrow("newer than 1");
    expect(unfinishedSwitch(await readUpdateState(stateFile, log))?.id).toBe(ID);
  });

  test("keepSwitched only forgets the switch", async () => {
    await record(null);
    await keepSwitched(stateFile, log);
    const state = await readUpdateState(stateFile, log);
    expect(unfinishedSwitch(state)).toBeUndefined();
    expect(state.failed).toEqual([]);
  });
});

test("the state file has the script's strings on lines of their own", async () => {
  await record(null);
  expect((await readFile(stateFile, "utf8")).split("\n")).toContain(`  "switching": "${ID}",`);
});

test("a reason keeps the end of a long output", () => {
  const long = cleanReason(`${"x".repeat(5000)}\nthe last line`);
  expect(long.length).toBe(2000);
  expect(long).toEndWith("| the last line");
});
