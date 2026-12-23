/**
 * The switch's own failures (spec §4.6): whatever fails, the engine's binary
 * comes back and changes are taken again. The whole engine is tested in
 * test/fake-runtime/update.e2e.test.ts.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fakeEngineBinary } from "../../../test/fake-release/release-server.ts";
import { FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { WriteGate } from "../api/gate.ts";
import { RuntimeError } from "../runtime/types.ts";
import { git } from "../store/git.ts";
import type { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { sha256Hex } from "./release.ts";
import { downloadPath, type ReadyBinary } from "./service.ts";
import { type EngineWork, Switcher, type SwitcherOptions } from "./switch.ts";

let home: string;
let bin: string;
let ready: ReadyBinary;
let gate: WriteGate;
let runtime: FakeRuntime;
/** What the switcher told the update service, and whether changes were taken then. */
let told: string[];
/** The commit each recorded switch named. */
let heads: (string | null)[];

beforeEach(async () => {
  home = await tempDir();
  bin = join(home, "bin");
  gate = new WriteGate();
  runtime = new FakeRuntime();
  told = [];
  heads = [];
  await git(home, ["init", "--quiet", "--initial-branch=main"]);
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, "board-engine"), fakeEngineBinary("0.13.0"));
  await chmod(join(bin, "board-engine"), 0o755);
  await writeFile(join(bin, "board-engine-start"), "#!/bin/sh\n");
  const path = downloadPath(bin, "0.14.0");
  const binary = fakeEngineBinary("0.14.0");
  await writeFile(path, binary);
  const sha256 = sha256Hex(new TextEncoder().encode(String(binary)));
  ready = { version: "0.14.0", path, sha256, contract: 2, min_contract: 1 };
});
afterEach(() => removeDir(home));

function open(): boolean {
  try {
    gate.enter()();
    return true;
  } catch {
    return false;
  }
}

function switcher(work: Partial<EngineWork> = {}, more: Partial<SwitcherOptions> = {}): Switcher {
  const tell = (what: string) => async () => void told.push(`${what}, open: ${open()}`);
  return new Switcher({
    version: "0.13.0",
    binDir: bin,
    home,
    store: { dataDir: home, commit: async () => {} } as unknown as Store,
    runtime,
    gate,
    work: { busy: () => undefined, hold: async () => {}, release: async () => {}, ...work },
    updater: () => ({
      recordSwitch: async (record) => {
        heads.push(record.head);
        await tell("recorded")();
      },
      switchUndone: tell("undone"),
      switchFailed: async (_, reason) => void told.push(`refused, open: ${open()}: ${reason}`),
    }),
    log: () => {},
    quietPollMs: 1,
    ...more,
  });
}

const context = { phase: () => {}, recheck: () => {} };
const installed = () => readFile(join(bin, "board-engine"), "utf8");
const lost = () => {
  throw new Error("the disk is full");
};

test("work that doesn't start again doesn't keep changes out: a switch that didn't begin", async () => {
  runtime.failNext("start", new RuntimeError("unavailable", "herdr-core is gone"));
  const beginning = switcher({ release: async () => lost() }).switchTo(ready, context);
  // The reason it didn't begin, not the later error.
  await expect(beginning).rejects.toThrow("herdr-core is gone");
  expect(open()).toBe(true);
  expect(await installed()).toContain("0.13.0");
});

test("work that doesn't start again doesn't keep changes out: a script that hangs", async () => {
  await switcher({ release: async () => lost() }, { handoverMs: 5 }).switchTo(ready, context);
  expect(open()).toBe(false);
  while (told.length < 3) await Bun.sleep(1);
  // Reported last, when the engine is as it was.
  expect(told.slice(0, 2)).toEqual(["recorded, open: false", "undone, open: false"]);
  expect(told[2]).toStartWith("refused, open: true: the start script");
  expect(await installed()).toContain("0.13.0");
});

test("work that doesn't start again, after it was busy: the switch waits on", async () => {
  let looks = 0;
  const work = {
    // Quiet, then busy once held, then quiet for good.
    busy: () => (++looks === 2 ? "a run is starting" : undefined),
    release: async () => lost(),
  };
  await switcher(work, { handoverMs: 60_000 }).switchTo(ready, context);
  expect(await installed()).toContain("0.14.0");
});

test("a new binary that can't be kept for later doesn't keep this engine's from coming back", async () => {
  runtime.program(() => true, {});
  const start = runtime.start.bind(runtime);
  runtime.start = async (...args) => {
    await mkdir(join(ready.path, "in-the-way"), { recursive: true });
    await start(...args);
    throw new RuntimeError("unavailable", "no answer");
  };
  await expect(switcher().switchTo(ready, context)).rejects.toThrow("no answer");
  expect(await installed()).toContain("0.13.0");
  expect(told).toEqual(["recorded, open: false", "undone, open: false"]);
  // It may have started: it can't end this engine any more.
  expect(runtime.allTerminals()).toEqual([]);
});

test("a binary that can't be put back: the engine runs on, the switch stays recorded, and the next try puts it back", async () => {
  const previous = join(bin, "board-engine.previous");
  const start = runtime.start.bind(runtime);
  runtime.start = async () => {
    await rm(previous);
    throw new RuntimeError("unavailable", "no answer");
  };
  const switching = switcher();
  await expect(switching.switchTo(ready, context)).rejects.toThrow(
    /^no answer; v0\.13\.0 runs on, but its binary couldn't be put back.*next start goes back to it$/,
  );
  expect(open()).toBe(true);
  // Not undone: the next start's script must still find it.
  expect(told).toEqual(["recorded, open: false"]);
  await expect(switching.switchTo(ready, context)).rejects.toThrow("couldn't be put back");

  await writeFile(previous, fakeEngineBinary("0.13.0"));
  await chmod(previous, 0o755);
  runtime.start = start;
  await switching.switchTo(ready, context);
  expect(told).toEqual(["recorded, open: false", "undone, open: false", "recorded, open: false"]);
  expect(await installed()).toContain("0.14.0");
  expect(await readFile(previous, "utf8")).toContain("0.13.0");
  await switching.stop();
});

test("only a data folder without commits is recorded without one", async () => {
  await switcher({}, { handoverMs: 60_000 }).switchTo(ready, context);
  expect(heads).toEqual([null]);
});

test("the data folder's last commit is recorded", async () => {
  await git(home, ["commit", "--quiet", "--allow-empty", "--message=x"]);
  await switcher({}, { handoverMs: 60_000 }).switchTo(ready, context);
  expect(heads).toEqual([(await git(home, ["rev-parse", "HEAD"])).trim()]);
});

test.each([
  ["a branch it can't read", () => writeFile(join(home, ".git/refs/heads/main"), "garbage\n")],
  ["no repository", () => rm(join(home, ".git/HEAD"))],
])("git failing to name the last commit refuses the switch: %s", async (_, breakIt) => {
  await git(home, ["commit", "--quiet", "--allow-empty", "--message=x"]);
  await breakIt();
  await expect(switcher().switchTo(ready, context)).rejects.toThrow("last commit");
  expect(told).toEqual([]);
  expect(await installed()).toContain("0.13.0");
  expect(open()).toBe(true);
});
