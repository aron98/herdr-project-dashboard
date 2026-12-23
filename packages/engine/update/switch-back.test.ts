/** The way back from a switch (spec §4.6), and the state file the start script reads. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "../store/git.ts";
import type { Migration } from "../store/migrate.ts";
import { rollbackBranch } from "../store/rollback.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { readUpdateState, switchId, unfinishedSwitch, writeUpdateState } from "./state.ts";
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
  switchBack({ stateFile, version: "0.13.0", id: ID, reason: "boom", log, ...options });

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
