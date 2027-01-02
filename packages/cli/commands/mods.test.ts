/**
 * `board mods install | uninstall` against a temporary app home and a fake
 * `herdr-app`; never the person's `~/.config/herdr-app`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOARD_CONTRACT } from "@herdr-board/core";
import { DEFAULT_RELEASE_SOURCE } from "@herdr-board/engine";
import { FakeReleaseServer } from "../../../test/fake-release/release-server.ts";
import { type CliOptions, main } from "../main.ts";
import { addPulse, formatLayout } from "../mods/layout.ts";
import { DEFAULT_WINDOW } from "../mods/testing.ts";
import { DEFAULT_MODS_DIR, modsContract } from "./mods.ts";

let root: string;
let appHome: string;
let configDir: string;
let modsDir: string;

/** What the fake `herdr-app` was asked, and the layout its window shows (null: no window). */
let calls: string[][];
let shown: string | null;
let failCheck: string | null;
/** How the fake `layout.clone` writes the clone; default: at once, whole. */
let writeClone: ((path: string, text: string) => Promise<void>) | null;

const KEYS = {
  global: { "cmd-t": "tab.new", "cmd-shift-i": "app.help" },
  terminal: { "cmd-c": "terminal.copy" },
};
/** A keys.json as Herdr writes it, in its own formatting, which uninstall must give back. */
const KEYS_TEXT = `{\n    "global": {"cmd-t": "tab.new", "cmd-shift-i": "app.help"},\n    "terminal": {"cmd-c": "terminal.copy"}\n}\n`;
const MAIN_TEXT = `${JSON.stringify(DEFAULT_WINDOW)}\n`;

async function fakeHerdrApp(args: readonly string[], env: Readonly<Record<string, string>>) {
  calls.push([...args]);
  expect(env.HERDR_APP_HOME).toBe(appHome);
  const [command, name, json] = args;
  if (command === "status") {
    return shown === null
      ? { code: 1, stdout: "", stderr: "no window" }
      : { code: 0, stdout: JSON.stringify({ layout: shown, errors: [] }), stderr: "" };
  }
  if (command === "check") {
    const failed = failCheck !== null && (name as string).endsWith(failCheck);
    return failed
      ? { code: 1, stdout: "", stderr: "TypeError: boom" }
      : { code: 0, stdout: `check passed: ${name}`, stderr: "" };
  }
  if (command === "do") {
    if (shown === null) return { code: 1, stdout: "", stderr: "no window for this home" };
    const a = JSON.parse(json as string) as { name: string; as?: string };
    if (name === "layout.clone") {
      const layout = JSON.parse(await readFile(join(appHome, "layouts", `${a.name}.json`), "utf8"));
      layout.cloned_from = { name: a.name, version: "1.0" };
      const path = join(appHome, "layouts", `${a.as}.json`);
      const text = `${JSON.stringify(layout, null, 2)}\n`;
      await (writeClone ?? writeFile)(path, text);
      shown = a.as as string;
      return { code: 0, stdout: "{}", stderr: "" };
    }
    if (name === "layout.switch") {
      shown = a.name;
      return { code: 0, stdout: "{}", stderr: "" };
    }
  }
  return { code: 1, stdout: "", stderr: `unexpected herdr-app ${args.join(" ")}` };
}

/** A small mods folder: two mods with a lib, a test file and keys. */
async function writeSourceMods(dir: string) {
  for (const name of ["board-pulse", "board-inbox"]) {
    await mkdir(join(dir, name, "lib"), { recursive: true });
    await writeFile(join(dir, name, "mod.json"), '{ "place": "none" }\n');
    await writeFile(join(dir, name, "main.js"), `// ${name}\n`);
    await writeFile(join(dir, name, "lib", "board-client.js"), "// client\n");
    await writeFile(join(dir, name, `${name}.test.ts`), "// a test, not shipped\n");
  }
  await mkdir(join(dir, "dev-feed"), { recursive: true });
  await writeFile(join(dir, "dev-feed", "mod.json"), "{}\n");
  await writeFile(join(dir, "build.ts"), "// not a mod\n");
  await writeFile(
    join(dir, "keys.json"),
    `${JSON.stringify({ global: { "cmd-shift-i": "mod.open:board-inbox" } })}\n`,
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "herdr-board-mods-"));
  appHome = join(root, "herdr-app");
  configDir = join(root, "herdr-board");
  modsDir = join(root, "src-mods");
  calls = [];
  shown = "mine";
  failCheck = null;
  writeClone = null;
  await mkdir(join(appHome, "layouts"), { recursive: true });
  await mkdir(join(appHome, "mods", "agents"), { recursive: true });
  await writeFile(join(appHome, "mods", "agents", "main.js"), "// Herdr's\n");
  await writeFile(join(appHome, "layouts", "main.json"), MAIN_TEXT);
  await writeFile(join(appHome, "layouts", "mine.json"), MAIN_TEXT.replace('"root"', '"my-root"'));
  await writeFile(
    join(appHome, "installed.json"),
    JSON.stringify({ "layout:main": { json: "1" }, agents: { "main.js": "1" } }),
  );
  await writeFile(join(appHome, "shared.json"), JSON.stringify({ layout: "mine" }));
  await writeFile(join(appHome, "keys.json"), KEYS_TEXT);
  await writeSourceMods(modsDir);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** Every file and symlink under `dir`, with its content or target. */
async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const visit = async (sub: string) => {
    for (const entry of await readdir(join(dir, sub), { withFileTypes: true })) {
      const path = sub === "" ? entry.name : `${sub}/${entry.name}`;
      const full = join(dir, path);
      if ((await lstat(full)).isSymbolicLink()) out[path] = `-> ${await readlink(full)}`;
      else if (entry.isDirectory()) {
        out[`${path}/`] = "";
        await visit(path);
      } else out[path] = await readFile(full, "utf8");
    }
  };
  await visit("");
  return out;
}

interface Run {
  code: number;
  out: string[];
  err: string[];
  questions: string[];
}

/**
 * Runs `board mods …` answering each question with the next of `answers`
 * (then no; `undefined` is "couldn't ask").
 */
async function board(
  argv: string[],
  answers: (boolean | undefined)[] = [],
  extra: CliOptions = {},
) {
  const run: Run = { code: 0, out: [], err: [], questions: [] };
  const queue = [...answers];
  run.code = await main(["mods", ...argv], {
    home: root,
    configDir,
    cwd: root,
    env: { HERDR_APP_HOME: appHome },
    out: (t) => run.out.push(t),
    err: (t) => run.err.push(t),
    ask: async (q) => {
      run.questions.push(q);
      return queue.length > 0 ? queue.shift() : false;
    },
    herdrApp: fakeHerdrApp,
    platform: "darwin",
    cloneWaitMs: 500,
    ...extra,
  });
  return run;
}

const install = (answers: (boolean | undefined)[] = [], ...flags: string[]) =>
  board(["install", "--from", modsDir, ...flags], answers);
const uninstall = (answers: (boolean | undefined)[] = [], ...flags: string[]) =>
  board(["uninstall", ...flags], answers);

const layoutOf = async (name: string) =>
  JSON.parse(await readFile(join(appHome, "layouts", `${name}.json`), "utf8"));
const keysOf = async () => JSON.parse(await readFile(join(appHome, "keys.json"), "utf8"));
const pulseOn = (layout: { children: { children?: { id: string; floating?: unknown[] }[] }[] }) =>
  layout.children[1]?.children?.find((n) => n.id === "main")?.floating;

describe("board mods install", () => {
  test("copies the mods, merges the keys, adds the drawer to the shown layout, checks each mod", async () => {
    const run = await install([true]);
    expect(run.err).toEqual([]);
    expect(run.code).toBe(0);
    const home = await snapshot(join(appHome, "mods"));
    expect(Object.keys(home).sort()).toEqual([
      "agents/",
      "agents/main.js",
      "board-inbox/",
      "board-inbox/lib/",
      "board-inbox/lib/board-client.js",
      "board-inbox/main.js",
      "board-inbox/mod.json",
      "board-pulse/",
      "board-pulse/lib/",
      "board-pulse/lib/board-client.js",
      "board-pulse/main.js",
      "board-pulse/mod.json",
    ]);
    expect((await lstat(join(appHome, "mods", "board-pulse"))).isSymbolicLink()).toBe(false);
    // The key was used (app.help): asked, and taken on yes.
    expect(run.questions).toEqual([
      'The key cmd-shift-i (global) runs "app.help". Use it for "mod.open:board-inbox" instead?',
    ]);
    expect(await keysOf()).toEqual({
      ...KEYS,
      global: { ...KEYS.global, "cmd-shift-i": "mod.open:board-inbox" },
    });
    expect(pulseOn(await layoutOf("mine"))).toEqual([
      {
        id: "board-pulse",
        content: { mod: "board-pulse" },
        edge: "right",
        align: "center",
        peek: 66,
      },
    ]);
    expect(await readFile(join(appHome, "layouts", "main.json"), "utf8")).toBe(MAIN_TEXT);
    expect(calls.filter((c) => c[0] === "check")).toEqual([
      ["check", join(appHome, "mods", "board-inbox")],
      ["check", join(appHome, "mods", "board-pulse")],
    ]);
  });

  test("is idempotent: a second run asks nothing and changes nothing", async () => {
    await install([true]);
    const after = await snapshot(appHome);
    const record = await readFile(join(configDir, "mods-install.json"), "utf8");
    const again = await install();
    expect(again.code).toBe(0);
    expect(again.questions).toEqual([]);
    expect(await snapshot(appHome)).toEqual(after);
    expect(await readFile(join(configDir, "mods-install.json"), "utf8")).toBe(record);
    expect(again.out).toContain("✓ mods/board-pulse: up to date");
    expect(again.out).toContain("✓ layout mine: has the pulse drawer");
  });

  test("a key the person keeps isn't asked about again, until --ask-again", async () => {
    const first = await install([false]);
    expect(first.code).toBe(0);
    expect(first.out).toContain(
      '- key cmd-shift-i (global): kept "app.help"; not bound to "mod.open:board-inbox"',
    );
    // Nothing of install's in keys.json: the file is as Herdr wrote it.
    expect(await readFile(join(appHome, "keys.json"), "utf8")).toBe(KEYS_TEXT);
    const after = await snapshot(appHome);
    const again = await install([true]);
    expect(again.questions).toEqual([]);
    expect(again.out).toContain(
      '- key cmd-shift-i (global): kept "app.help"; not bound to "mod.open:board-inbox" ' +
        "(you said no before; --ask-again asks again)",
    );
    expect(await snapshot(appHome)).toEqual(after);
    const asked = await install([true], "--ask-again");
    expect(asked.questions).toHaveLength(1);
    expect((await keysOf()).global["cmd-shift-i"]).toBe("mod.open:board-inbox");
    // Uninstall forgets the noes along with the rest.
    await uninstall();
    expect(existsSync(join(configDir, "mods-install.json"))).toBe(false);
  });

  test("a no without a terminal isn't remembered", async () => {
    await install([undefined]);
    expect(await readFile(join(appHome, "keys.json"), "utf8")).toBe(KEYS_TEXT);
    const again = await install([true]);
    expect(again.questions).toHaveLength(1);
    expect((await keysOf()).global["cmd-shift-i"]).toBe("mod.open:board-inbox");
  });

  test("a run that can't ask, even with --ask-again, keeps the earlier noes", async () => {
    await symlink(join(modsDir, "board-pulse"), join(appHome, "mods", "board-pulse"));
    // No to the symlink, no to the key.
    await install([false, false]);
    const recordOf = async () =>
      JSON.parse(await readFile(join(configDir, "mods-install.json"), "utf8")).homes[appHome];
    const declined = (await recordOf()).declined;
    expect(Object.keys(declined.symlinks)).toEqual(["board-pulse"]);
    expect(declined.keys).toHaveLength(1);
    const blind = await install([undefined, undefined], "--ask-again");
    expect(blind.questions).toHaveLength(2);
    expect((await recordOf()).declined).toEqual(declined);
    // So the next run still doesn't ask.
    const again = await install([true, true]);
    expect(again.questions).toEqual([]);
    expect((await lstat(join(appHome, "mods", "board-pulse"))).isSymbolicLink()).toBe(true);
    expect(await readFile(join(appHome, "keys.json"), "utf8")).toBe(KEYS_TEXT);
    // A yes asked again does replace a no.
    await install([true, true], "--ask-again");
    expect((await recordOf()).declined).toBeUndefined();
  });

  test("--yes takes a key the person said no to before", async () => {
    await install([false]);
    const run = await install([], "--yes");
    expect(run.code).toBe(0);
    expect((await keysOf()).global["cmd-shift-i"]).toBe("mod.open:board-inbox");
  });

  test("a free key is bound without asking", async () => {
    await writeFile(join(appHome, "keys.json"), `${JSON.stringify({ global: {} })}\n`);
    const run = await install();
    expect(run.questions).toEqual([]);
    expect(await keysOf()).toEqual({ global: { "cmd-shift-i": "mod.open:board-inbox" } });
  });

  test("on other systems, cmd- keys become ctrl-", async () => {
    await writeFile(join(appHome, "keys.json"), "{}\n");
    await board(["install", "--from", modsDir], [], { platform: "linux" });
    expect(await keysOf()).toEqual({ global: { "ctrl-shift-i": "mod.open:board-inbox" } });
  });

  test("refreshes changed files only, and drops files the mod no longer has", async () => {
    await install([true]);
    // The app writes these into a mod's folder when it loads it.
    await writeFile(join(appHome, "mods", "board-pulse", "jsconfig.json"), "{}");
    await writeFile(join(appHome, "mods", "board-pulse", "herdr.d.ts"), "// types");
    await writeFile(join(modsDir, "board-pulse", "main.js"), "// board-pulse v2\n");
    await rm(join(modsDir, "board-pulse", "lib"), { recursive: true });
    const run = await install();
    expect(run.out).toContain("✓ mods/board-pulse: updated 1 file(s)");
    expect(run.out).toContain("✓ mods/board-inbox: up to date");
    expect(await snapshot(join(appHome, "mods", "board-pulse"))).toEqual({
      "herdr.d.ts": "// types",
      "jsconfig.json": "{}",
      "main.js": "// board-pulse v2\n",
      "mod.json": '{ "place": "none" }\n',
    });
  });

  test("never overwrites a folder it didn't install", async () => {
    await mkdir(join(appHome, "mods", "board-inbox"));
    await writeFile(join(appHome, "mods", "board-inbox", "main.js"), "// someone's own\n");
    const run = await install([true]);
    expect(run.code).toBe(1);
    expect(run.out).toContain(
      "✗ mods/board-inbox is already there and wasn't installed by board: move it away, then run again",
    );
    expect(await readFile(join(appHome, "mods", "board-inbox", "main.js"), "utf8")).toBe(
      "// someone's own\n",
    );
    expect(existsSync(join(appHome, "mods", "board-pulse", "main.js"))).toBe(true);
    // Uninstall leaves it alone too.
    await uninstall();
    expect(await readFile(join(appHome, "mods", "board-inbox", "main.js"), "utf8")).toBe(
      "// someone's own\n",
    );
  });

  test("asks before replacing a symlinked mod, and uninstall puts the symlink back", async () => {
    const before = await snapshot(appHome);
    await symlink(join(modsDir, "board-pulse"), join(appHome, "mods", "board-pulse"));
    const linked = await snapshot(appHome);
    const kept = await install([false, false]);
    expect(kept.questions[0]).toStartWith("mods/board-pulse is a symlink to ");
    expect((await lstat(join(appHome, "mods", "board-pulse"))).isSymbolicLink()).toBe(true);
    await uninstall();
    expect(await snapshot(appHome)).toEqual(linked);

    // The no is remembered: not asked again while the symlink is as it was.
    await install([false]);
    const quiet = await install([true]);
    expect(quiet.questions.some((q) => q.startsWith("mods/board-pulse"))).toBe(false);
    expect(quiet.out).toContain(
      "- mods/board-pulse: left the symlink as it is (you said no before; --ask-again asks again)",
    );
    expect((await lstat(join(appHome, "mods", "board-pulse"))).isSymbolicLink()).toBe(true);
    await uninstall();
    expect(await snapshot(appHome)).toEqual(linked);

    const replaced = await install([true, false]);
    expect(replaced.code).toBe(0);
    expect((await lstat(join(appHome, "mods", "board-pulse"))).isDirectory()).toBe(true);
    await uninstall();
    expect(await snapshot(appHome)).toEqual(linked);
    expect(before).not.toEqual(linked);
  });

  test("a folder without mods changes nothing installed", async () => {
    await install([true]);
    const after = await snapshot(appHome);
    const empty = join(root, "empty");
    await mkdir(empty);
    const run = await board(["install", "--from", empty]);
    expect(run.code).toBe(1);
    expect(run.out).toContain(`✗ no board-* mods in ${empty}`);
    expect(await snapshot(appHome)).toEqual(after);
  });

  test("reports a mod that fails herdr-app check", async () => {
    failCheck = "board-inbox";
    const run = await install([true]);
    expect(run.code).toBe(1);
    expect(run.out).toContain("✗ herdr-app check board-inbox: TypeError: boom");
    expect(run.out).toContain("✓ herdr-app check board-pulse");
  });

  test("--no-check skips the checks; --json prints the outcome", async () => {
    const run = await install([true], "--no-check", "--json");
    expect(calls.some((c) => c[0] === "check")).toBe(false);
    expect(run.out).toHaveLength(1);
    const json = JSON.parse(run.out[0] as string);
    expect(json.app_home).toBe(appHome);
    expect(json.problems).toEqual([]);
    expect(json.log).toContain("✓ mods/board-pulse: installed");
  });

  test("without keys.json yet, installs the rest and says to start the app first", async () => {
    await rm(join(appHome, "keys.json"));
    const run = await install();
    expect(run.code).toBe(1);
    expect(run.out).toContain(
      "✗ keys.json isn't there yet: start the Herdr app once, then run board mods install again",
    );
    expect(existsSync(join(appHome, "keys.json"))).toBe(false);
    expect(pulseOn(await layoutOf("mine"))).toHaveLength(1);
  });
});

describe("Herdr's own layout shown", () => {
  beforeEach(async () => {
    shown = "main";
    await writeFile(join(appHome, "shared.json"), JSON.stringify({ layout: "main" }));
  });

  test("asks before cloning (which switches) and adds the drawer to the clone", async () => {
    const run = await install([true, true]);
    expect(run.code).toBe(0);
    expect(run.questions[1]).toBe(
      `Herdr's "main" layout is read-only, so the pulse drawer goes into a personal copy. ` +
        `Clone it as "main-board" (layout.clone), add the drawer there and switch to it?`,
    );
    expect(calls).toContainEqual(["do", "layout.clone", '{"name":"main","as":"main-board"}']);
    expect(await readFile(join(appHome, "layouts", "main.json"), "utf8")).toBe(MAIN_TEXT);
    const clone = await layoutOf("main-board");
    expect(clone.cloned_from).toEqual({ name: "main", version: "1.0" });
    expect(pulseOn(clone)).toHaveLength(1);
    expect(shown).toBe("main-board");
    // Again: the clone has it, nothing asked about the layout.
    const again = await install();
    expect(again.questions).toEqual([]);
  });

  test("on no, leaves the layouts alone and doesn't switch, nor ask again", async () => {
    const run = await install([true, false]);
    expect(run.code).toBe(0);
    expect(calls.some((c) => c[0] === "do")).toBe(false);
    expect(existsSync(join(appHome, "layouts", "main-board.json"))).toBe(false);
    expect(shown).toBe("main");
    expect(run.out).toContain(
      "- the pulse drawer: not added (run again with --layout <your layout> to pick one)",
    );
    const again = await install([true]);
    expect(again.questions).toEqual([]);
    expect(again.out).toContain(
      "- the pulse drawer: not added (run again with --layout <your layout> to pick one; " +
        "you said no before; --ask-again asks again)",
    );
    expect(existsSync(join(appHome, "layouts", "main-board.json"))).toBe(false);
    // --ask-again asks, and a yes clones.
    const asked = await install([true], "--ask-again");
    expect(asked.questions).toHaveLength(1);
    expect(pulseOn(await layoutOf("main-board"))).toHaveLength(1);
    expect(shown).toBe("main-board");
  });

  test("a drawer taken out of the clone is put back, and uninstall still deletes the clone", async () => {
    const before = await snapshot(appHome);
    await install([true, true]);
    // The person takes the drawer out of the clone by hand.
    const clone = await layoutOf("main-board");
    const main = clone.children[1].children.find((n: { id: string }) => n.id === "main");
    delete main.floating;
    await writeFile(join(appHome, "layouts", "main-board.json"), JSON.stringify(clone));
    const again = await install();
    expect(again.code).toBe(0);
    expect(again.questions).toEqual([]);
    expect(again.out).toContain("✓ layout main-board: added the pulse drawer again");
    expect(pulseOn(await layoutOf("main-board"))).toHaveLength(1);
    const record = JSON.parse(await readFile(join(configDir, "mods-install.json"), "utf8"));
    expect(record.homes[appHome].layout).toEqual({ name: "main-board", cloned: { from: "main" } });
    await uninstall([true]);
    expect(shown).toBe("main");
    expect(await snapshot(appHome)).toEqual(before);
  });

  test("waits for layout.clone to finish writing the clone", async () => {
    writeClone = async (path, text) => {
      await writeFile(path, text.slice(0, 10));
      setTimeout(() => void writeFile(path, text), 100);
    };
    const run = await install([true, true]);
    expect(run.code).toBe(0);
    expect(pulseOn(await layoutOf("main-board"))).toHaveLength(1);
  });

  test("a clone that doesn't parse is still recorded: the next install adds the drawer, uninstall deletes it", async () => {
    const before = await snapshot(appHome);
    let full = "";
    writeClone = async (path, text) => {
      full = text;
      await writeFile(path, "{ not json");
    };
    const run = await install([true, true]);
    expect(run.code).toBe(1);
    expect(run.out.some((l) => l.startsWith("✗ layout main-board:"))).toBe(true);
    await writeFile(join(appHome, "layouts", "main-board.json"), full);
    const again = await install();
    expect(again.code).toBe(0);
    expect(again.questions).toEqual([]);
    expect(pulseOn(await layoutOf("main-board"))).toHaveLength(1);
    await uninstall([true]);
    expect(await snapshot(appHome)).toEqual(before);
  });

  test("an existing clone it didn't make: uninstall asks and switches back to the layout shown before", async () => {
    const own = `${JSON.stringify({ ...DEFAULT_WINDOW, id: "own" })}\n`;
    await writeFile(join(appHome, "layouts", "main-board.json"), own);
    const before = await snapshot(appHome);
    const run = await install([true, true]);
    expect(run.code).toBe(0);
    expect(run.questions[1]).toBe(
      `Herdr's "main" layout is read-only. Add the pulse drawer to your layout "main-board" and switch to it?`,
    );
    expect(shown).toBe("main-board");
    expect(pulseOn(await layoutOf("main-board"))).toHaveLength(1);
    const out = await uninstall([true]);
    expect(out.questions).toEqual([
      `board mods install switched the window from the layout "main" to "main-board". Switch back to "main"?`,
    ]);
    expect(shown).toBe("main");
    // The person's clone is kept, as it was.
    expect(await snapshot(appHome)).toEqual(before);
  });

  test("an existing clone with the drawer already: the switch is still undone, the drawer stays", async () => {
    const withDrawer = formatLayout(addPulse(DEFAULT_WINDOW));
    await writeFile(join(appHome, "layouts", "main-board.json"), withDrawer);
    const run = await install([true, true]);
    expect(run.out).toContain("✓ layout main-board: has the pulse drawer already");
    expect(shown).toBe("main-board");
    const out = await uninstall([true]);
    expect(out.out).toContain("✓ switched back to the layout main");
    expect(shown).toBe("main");
    expect(await readFile(join(appHome, "layouts", "main-board.json"), "utf8")).toBe(withDrawer);
  });

  test("uninstall leaves the window on the clone it didn't make when the person says no", async () => {
    await writeFile(join(appHome, "layouts", "main-board.json"), MAIN_TEXT);
    await install([true, true]);
    const out = await uninstall([false]);
    expect(out.out).toContain("- kept the layout main-board shown");
    expect(shown).toBe("main-board");
    expect(pulseOn(await layoutOf("main-board"))).toBeUndefined();
  });

  test("without a running window, reads the layout from shared.json and says the clone needs the app", async () => {
    shown = null;
    const run = await install([true, true]);
    expect(run.code).toBe(1);
    expect(run.out.some((l) => l.startsWith("✗ couldn't clone main:"))).toBe(true);
    expect(existsSync(join(appHome, "layouts", "main-board.json"))).toBe(false);
  });

  test("uninstall asks, switches back to main and deletes the clone: the home is as before", async () => {
    const before = await snapshot(appHome);
    await install([true, true]);
    const run = await uninstall([true]);
    expect(run.code).toBe(0);
    expect(run.questions).toEqual([
      `board mods install cloned Herdr's "main" layout as "main-board". Delete "main-board" and switch back to "main"?`,
    ]);
    expect(shown).toBe("main");
    expect(await snapshot(appHome)).toEqual(before);
    expect(existsSync(join(configDir, "mods-install.json"))).toBe(false);
  });

  test("uninstall keeps the clone on no, without the drawer", async () => {
    await install([true, true]);
    await uninstall([false]);
    const clone = await layoutOf("main-board");
    expect(pulseOn(clone)).toBeUndefined();
    expect(shown).toBe("main-board");
  });

  test("--layout picks the person's own layout instead", async () => {
    const run = await install([true], "--layout", "mine");
    expect(run.questions).toHaveLength(1); // only the key
    expect(pulseOn(await layoutOf("mine"))).toHaveLength(1);
  });
});

describe("--layout naming another layout than install used", () => {
  const OTHER_TEXT = MAIN_TEXT.replace('"root"', '"other-root"');
  beforeEach(async () => {
    await writeFile(join(appHome, "layouts", "other.json"), OTHER_TEXT);
  });

  test("moves the drawer from the person's layout to the other one", async () => {
    const before = await snapshot(appHome);
    await install([true]);
    expect(pulseOn(await layoutOf("mine"))).toHaveLength(1);
    const run = await install([], "--layout", "other");
    expect(run.code).toBe(0);
    expect(run.out).toContain("- the pulse drawer: moving it from the layout mine to other");
    expect(run.out).toContain("✓ layout other: added the pulse drawer");
    // The old layout is byte for byte as it was before install.
    expect(await readFile(join(appHome, "layouts", "mine.json"), "utf8")).toBe(
      before["layouts/mine.json"] as string,
    );
    expect(pulseOn(await layoutOf("other"))).toHaveLength(1);
    // Running again without --layout keeps it there.
    const again = await install();
    expect(again.out).toContain("✓ layout other: has the pulse drawer");
    await uninstall();
    expect(await snapshot(appHome)).toEqual(before);
  });

  test("from a clone install made: asks to delete it and switch back, then adds the drawer", async () => {
    shown = "main";
    await writeFile(join(appHome, "shared.json"), JSON.stringify({ layout: "main" }));
    const before = await snapshot(appHome);
    await install([true, true]);
    expect(shown).toBe("main-board");
    const run = await install([true], "--layout", "other");
    expect(run.code).toBe(0);
    expect(run.questions).toEqual([
      `board mods install cloned Herdr's "main" layout as "main-board". Delete "main-board" and switch back to "main"?`,
    ]);
    expect(existsSync(join(appHome, "layouts", "main-board.json"))).toBe(false);
    expect(shown).toBe("main");
    expect(pulseOn(await layoutOf("other"))).toHaveLength(1);
    await uninstall();
    expect(await snapshot(appHome)).toEqual(before);
  });

  test("Herdr's layout whose clone install already uses isn't a move", async () => {
    shown = "main";
    await install([true, true]);
    const after = await snapshot(appHome);
    const run = await install([], "--layout", "main");
    expect(run.questions).toEqual([]);
    expect(run.out).toContain("✓ layout main-board: has the pulse drawer");
    expect(await snapshot(appHome)).toEqual(after);
  });

  test("a new layout that can't take the drawer: the old one keeps it", async () => {
    await install([true]);
    const after = await snapshot(appHome);
    const missing = await install([], "--layout", "nowhere");
    expect(missing.code).toBe(1);
    expect(missing.out.some((l) => l.startsWith("✗ there is no layout nowhere"))).toBe(true);
    expect(missing.out).toContain("- the pulse drawer: stays in the layout mine");
    expect(missing.out.some((l) => l.includes("moving it"))).toBe(false);
    await writeFile(join(appHome, "layouts", "other.json"), "{ not json");
    const broken = await install([], "--layout", "other");
    expect(broken.code).toBe(1);
    expect(broken.out.some((l) => l.startsWith("✗ layout other:"))).toBe(true);
    expect(pulseOn(await layoutOf("mine"))).toHaveLength(1);
    const { "layouts/other.json": _, ...rest } = after;
    const { "layouts/other.json": __, ...now } = await snapshot(appHome);
    expect(now).toEqual(rest);
  });

  test("Herdr's layout the person won't have cloned: the old one keeps the drawer", async () => {
    await install([true]);
    const after = await snapshot(appHome);
    const run = await install([false], "--layout", "main");
    expect(run.questions).toEqual([
      `Herdr's "main" layout is read-only, so the pulse drawer goes into a personal copy. Clone it as "main-board" (layout.clone), add the drawer there and switch to it?`,
    ]);
    expect(run.out).toContain("- the pulse drawer: stays in the layout mine");
    expect(pulseOn(await layoutOf("mine"))).toHaveLength(1);
    expect(calls.some((c) => c[0] === "do")).toBe(false);
    const { "mods-install.json": _a, ...rest } = after;
    const { "mods-install.json": _b, ...now } = await snapshot(appHome);
    expect(now).toEqual(rest);
  });

  test("an old layout it can't take the drawer out of: says so, and changes nothing", async () => {
    await install([true]);
    await writeFile(join(appHome, "layouts", "mine.json"), "{ not json");
    const run = await install([], "--layout", "other");
    expect(run.code).toBe(1);
    expect(run.out).toContain(
      "✗ couldn't take the pulse drawer out of the layout mine, so it stays there",
    );
    expect(await readFile(join(appHome, "layouts", "other.json"), "utf8")).toBe(OTHER_TEXT);
  });
});

describe("board mods uninstall", () => {
  test("removes exactly what install added: the home is byte for byte as before", async () => {
    const before = await snapshot(appHome);
    await install([true]);
    // The app has loaded the mods meanwhile.
    await writeFile(join(appHome, "mods", "board-inbox", "jsconfig.json"), "{}");
    const run = await uninstall();
    expect(run.code).toBe(0);
    expect(run.out).toContain('✓ key cmd-shift-i (global): back to "app.help"');
    expect(await snapshot(appHome)).toEqual(before);
    expect(existsSync(join(configDir, "mods-install.json"))).toBe(false);
    // The record's folder, which install made, goes too.
    expect(existsSync(configDir)).toBe(false);
  });

  test("a mods folder install made goes too", async () => {
    await rm(join(appHome, "mods"), { recursive: true });
    const before = await snapshot(appHome);
    await install([true]);
    expect(existsSync(join(appHome, "mods", "board-pulse"))).toBe(true);
    await uninstall();
    expect(await snapshot(appHome)).toEqual(before);
  });

  test("keeps what the person changed since: their keys, their layout edits, their files", async () => {
    await install([true]);
    const keys = await keysOf();
    keys.global["cmd-shift-i"] = "app.palette";
    keys.global["cmd-n"] = "space.new";
    await writeFile(join(appHome, "keys.json"), JSON.stringify(keys));
    const mine = await layoutOf("mine");
    mine.theme = "dark";
    await writeFile(join(appHome, "layouts", "mine.json"), JSON.stringify(mine));
    await writeFile(join(appHome, "mods", "board-pulse", "notes.txt"), "mine");

    const run = await uninstall();
    expect(run.out).toContain("- key cmd-shift-i (global): kept, it was changed since");
    expect(run.out).toContain(
      "- mods/board-pulse: kept, it has files install didn't add (notes.txt)",
    );
    expect((await keysOf()).global).toEqual({
      ...KEYS.global,
      "cmd-shift-i": "app.palette",
      "cmd-n": "space.new",
    });
    const after = await layoutOf("mine");
    expect(after.theme).toBe("dark");
    expect(pulseOn(after)).toBeUndefined();
    expect(await snapshot(join(appHome, "mods", "board-pulse"))).toEqual({ "notes.txt": "mine" });
    expect(existsSync(join(appHome, "mods", "board-inbox"))).toBe(false);
  });

  test("with nothing installed, says so", async () => {
    const run = await uninstall();
    expect(run.code).toBe(0);
    expect(run.out[0]).toStartWith("nothing to uninstall");
  });

  test("records each app home on its own", async () => {
    const other = join(root, "other-app");
    await cp(appHome, other, { recursive: true });
    const before = await snapshot(other);
    await install([true]);
    // Uninstalling from the other home finds nothing of install's there.
    const run = await board(["uninstall", "--app-home", other]);
    expect(run.out[0]).toStartWith("nothing to uninstall");
    expect(await snapshot(other)).toEqual(before);
    expect(existsSync(join(configDir, "mods-install.json"))).toBe(true);
  });
});

describe("the engine's contract (§4.6)", () => {
  /** `board` reaches an engine whose `/v1/health` says this. */
  let releases: FakeReleaseServer;
  beforeEach(() => {
    releases = new FakeReleaseServer(DEFAULT_RELEASE_SOURCE);
  });
  /** `board` reaches an engine whose `/v1/health` says this, and the fake release server. */
  const engine = (health: Record<string, unknown>): CliOptions => ({
    env: { HERDR_APP_HOME: appHome, BOARD_URL: "http://127.0.0.1:7317", BOARD_TOKEN: "t" },
    releaseKeys: [releases.key.publicKey],
    fetch: (async (url: string, init?: RequestInit) => {
      if (url.startsWith("http://127.0.0.1:7317")) {
        expect(url).toBe("http://127.0.0.1:7317/v1/health");
        return Response.json({ status: "ok", ...health });
      }
      return releases.fetch(url, init);
    }) as unknown as typeof fetch,
  });
  const contractOf = async (contract: number) => {
    for (const name of ["board-pulse", "board-inbox"]) {
      await writeFile(
        join(modsDir, name, "lib", "contract.js"),
        `// Generated\nexport const BOARD_CONTRACT = ${contract};\n`,
      );
    }
  };

  /** A release `v<version>` on the fake release server whose mods speak `contract`. */
  const releaseMods = async (version: string, contract: number) => {
    const dir = join(root, `release-${version}`);
    await writeSourceMods(dir);
    for (const name of ["board-pulse", "board-inbox"]) {
      await writeFile(join(dir, name, "main.js"), `// ${name} of v${version}\n`);
      await writeFile(
        join(dir, name, "lib", "contract.js"),
        `// Generated\nexport const BOARD_CONTRACT = ${contract};\n`,
      );
    }
    const archive = join(root, `board-mods-${version}.tar.gz`);
    const tar = Bun.spawnSync([
      "tar",
      "-czf",
      archive,
      "-C",
      dir,
      "keys.json",
      "board-pulse",
      "board-inbox",
    ]);
    expect(tar.exitCode).toBe(0);
    return releases.release(version, {
      "board-mods.tar.gz": new Uint8Array(await readFile(archive)),
    });
  };

  test("mods older than the engine serves: installs the engine's release mods, verified", async () => {
    await contractOf(1);
    await releaseMods("0.20.0", 3);
    const run = await board(
      ["install", "--from", modsDir],
      [true],
      engine({ version: "0.20.0", contract: 3, min_contract: 2 }),
    );
    expect(run.err).toEqual([]);
    expect(run.code).toBe(0);
    expect(run.out[0]).toContain(
      `the mods in ${modsDir} (contract 1) are older than the engine at http://127.0.0.1:7317 (version 0.20.0, contract 2–3) serves; installing the mods of v0.20.0 (board-mods.tar.gz) instead`,
    );
    expect(run.out[1]).toBe(`Verified the mods of v0.20.0 from ${releases.source}`);
    expect(await readFile(join(appHome, "mods", "board-pulse", "main.js"), "utf8")).toBe(
      "// board-pulse of v0.20.0\n",
    );
    expect(releases.requests.map((r) => r.url)).toEqual([
      `${releases.source}/releases/download/v0.20.0/SHA256SUMS`,
      `${releases.source}/releases/download/v0.20.0/SHA256SUMS.minisig`,
      `${releases.source}/releases/download/v0.20.0/board-mods.tar.gz`,
    ]);
  });

  test("release mods that don't verify are refused, and nothing is installed", async () => {
    await contractOf(1);
    await releaseMods("0.20.0", 3);
    releases.replace("0.20.0", "board-mods.tar.gz", "tampered");
    const run = await board(
      ["install", "--from", modsDir],
      [true],
      engine({ version: "0.20.0", contract: 3, min_contract: 2 }),
    );
    expect(run.code).toBe(1);
    expect(run.err[0]).toContain("the mods of v0.20.0 from");
    expect(run.err[0]).toContain("were refused (checksum)");
    expect(run.err[0]).toContain("run board mods install from a checkout of v0.20.0");
    expect(existsSync(join(appHome, "mods", "board-pulse"))).toBe(false);
    expect(calls).toEqual([]);
  });

  test("an engine older than the mods without a release: says to update it", async () => {
    await contractOf(4);
    const run = await board(
      ["--json", "install", "--from", modsDir],
      [true],
      engine({ version: "0.13.0", contract: 1, min_contract: 1 }),
    );
    expect(run.code).toBe(1);
    const out = JSON.parse(run.out[0] as string);
    expect(out.problems[0]).toContain("is older than the mods");
    expect(out.problems[0]).toContain(`there is no release v0.13.0 at ${DEFAULT_RELEASE_SOURCE}`);
    expect(out.problems[0]).toContain("board engine update");
    expect(out.problems[0]).toContain("from a checkout of v0.13.0");
  });

  test("release mods of yet another contract are refused", async () => {
    await contractOf(1);
    await releaseMods("0.20.0", 1);
    const run = await board(
      ["install", "--from", modsDir],
      [true],
      engine({ version: "0.20.0", contract: 3, min_contract: 2 }),
    );
    expect(run.code).toBe(1);
    expect(run.err[0]).toContain("the mods of v0.20.0 speak contract 1");
    expect(existsSync(join(appHome, "mods", "board-pulse"))).toBe(false);
  });

  test("takes releases from [update] source in config.toml", async () => {
    releases = new FakeReleaseServer("https://mirror.test/board", releases.key);
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, "config.toml"),
      '[update]\nsource = "https://mirror.test/board"\n',
    );
    await contractOf(1);
    await releaseMods("0.20.0", 3);
    const run = await board(
      ["install", "--from", modsDir],
      [true],
      engine({ version: "0.20.0", contract: 3, min_contract: 2 }),
    );
    expect(run.code).toBe(0);
    expect(run.out[1]).toBe("Verified the mods of v0.20.0 from https://mirror.test/board");
  });

  describe("a compiled board, which has no mods of its own", () => {
    const compiled = (health: Record<string, unknown>): CliOptions => ({
      ...engine(health),
      compiled: true,
    });

    test("installs the mods of the engine's release, verified", async () => {
      await releaseMods("0.20.0", BOARD_CONTRACT);
      const health = { version: "0.20.0", contract: BOARD_CONTRACT, min_contract: 1 };
      const run = await board(["install"], [true], compiled(health));
      expect(run.err).toEqual([]);
      expect(run.code).toBe(0);
      expect(run.out[0]).toStartWith("Installing the mods of v0.20.0 (board-mods.tar.gz)");
      expect(run.out[1]).toBe(`Verified the mods of v0.20.0 from ${releases.source}`);
      expect(await readFile(join(appHome, "mods", "board-pulse", "main.js"), "utf8")).toBe(
        "// board-pulse of v0.20.0\n",
      );
    });

    test("an engine that can't be asked: installs nothing, says why and what to do", async () => {
      const before = await snapshot(appHome);
      const run = await board(["install"], [true], {
        ...compiled({}),
        fetch: (async () => {
          throw new TypeError("connection refused");
        }) as unknown as typeof fetch,
      });
      expect(run.code).toBe(1);
      expect(run.err[0]).toContain("can't ask the engine for its version");
      expect(run.err[0]).toContain("http://127.0.0.1:7317");
      expect(run.err[0]).toContain("board doctor");
      expect(run.err[0]).toContain("--from");
      expect(await snapshot(appHome)).toEqual(before);
    });

    test("no release, one without mods, and one that doesn't verify: installs nothing", async () => {
      const before = await snapshot(appHome);
      const health = { version: "0.20.0", contract: BOARD_CONTRACT, min_contract: 1 };
      const refused = async (why: string) => {
        const run = await board(["install"], [true], compiled(health));
        expect(run.code).toBe(1);
        expect(run.err[0]).toContain(why);
        expect(run.err[0]).toContain("checkout of v0.20.0 with --from");
        expect(await snapshot(appHome)).toEqual(before);
      };
      await refused("there is no release v0.20.0");
      releases.release("0.20.0", { "board-linux-x64": "board" });
      await refused("board-mods.tar.gz");
      await releaseMods("0.20.0", BOARD_CONTRACT);
      releases.replace("0.20.0", "board-mods.tar.gz", "tampered");
      await refused("were refused (checksum)");
    });

    test("--from installs that folder; uninstall needs no mods and no engine", async () => {
      const before = await snapshot(appHome);
      const health = { version: "0.20.0", contract: BOARD_CONTRACT, min_contract: 1 };
      const run = await board(["install", "--from", modsDir], [true], compiled(health));
      expect(run.code).toBe(0);
      expect(releases.requests).toEqual([]);
      const gone = await board(["uninstall"], [], { compiled: true });
      expect(gone.code).toBe(0);
      expect(await snapshot(appHome)).toEqual(before);
    });
  });

  test("this checkout's mods speak this source's contract", async () => {
    expect(await modsContract(DEFAULT_MODS_DIR)).toBe(BOARD_CONTRACT);
  });

  test("mods of a contract the engine serves are installed; mods from before the contract speak 1", async () => {
    // writeSourceMods writes no lib/contract.js: contract 1, which an engine from before serves.
    const run = await board(["install", "--from", modsDir], [true], engine({ version: "0.12.0" }));
    expect(run.code).toBe(0);
    expect(existsSync(join(appHome, "mods", "board-pulse"))).toBe(true);
  });
});

describe("the command line", () => {
  test("usage, unknown commands and options", async () => {
    const bare = await board([]);
    expect(bare.code).toBe(2);
    expect(bare.err[0]).toStartWith("board: Usage: board mods install | uninstall");
    expect((await board(["--help"])).out[0]).toStartWith("Usage: board mods install | uninstall");
    const unknown = await board(["frobnicate"]);
    expect(unknown.code).toBe(2);
    expect(unknown.err[0]).toStartWith("board: unknown command mods frobnicate");
    const bad = await board(["install", "--force"]);
    expect(bad.code).toBe(2);
    expect(bad.err[0]).toStartWith("board: unknown option --force");
    expect((await board(["install", "--layout"])).err[0]).toStartWith(
      "board: --layout needs a value",
    );
    expect((await board(["install", "extra"])).err[0]).toStartWith(
      "board: unexpected argument extra",
    );
  });

  test("a flag after --ask-again is still read", async () => {
    const run = await board(["install", "--from", modsDir, "--no-check", "--ask-again", "--json"]);
    expect(run.err).toEqual([]);
    expect(run.code).toBe(0);
    expect(JSON.parse(run.out[0] as string).problems).toEqual([]);
    const help = await board(["install", "--ask-again", "--help"]);
    expect(help.out[0]).toStartWith("Usage: board mods install | uninstall");
  });

  test("a flag after --yes is still read: --json and --help aren't taken as its value", async () => {
    const run = await board(["install", "--from", modsDir, "--yes", "--json"]);
    expect(run.code).toBe(0);
    expect(run.out).toHaveLength(1);
    expect(JSON.parse(run.out[0] as string).problems).toEqual([]);
    const help = await board(["install", "--yes", "--help"]);
    expect(help.out[0]).toStartWith("Usage: board mods install | uninstall");
    expect(existsSync(join(appHome, "mods", "board-view"))).toBe(false);
  });

  test("a relative --from is taken from the folder the command runs in", async () => {
    const run = await board(["install", "--from", "src-mods", "--yes", "--no-check"]);
    expect(run.code).toBe(0);
    expect(existsSync(join(appHome, "mods", "board-pulse", "main.js"))).toBe(true);
  });

  test("--yes agrees to every question", async () => {
    shown = "main";
    await writeFile(join(appHome, "shared.json"), JSON.stringify({ layout: "main" }));
    const run = await board(["install", "--from", modsDir, "--yes"]);
    expect(run.questions).toEqual([]);
    expect(run.code).toBe(0);
    expect((await keysOf()).global["cmd-shift-i"]).toBe("mod.open:board-inbox");
    expect(pulseOn(await layoutOf("main-board"))).toHaveLength(1);
  });

  test("--app-home and --from take ~ paths", async () => {
    const run = await board(
      ["install", "--app-home=~/herdr-app", "--from=~/src-mods", "--yes"],
      [],
      {
        env: {},
      },
    );
    expect(run.code).toBe(0);
    expect(existsSync(join(appHome, "mods", "board-pulse", "main.js"))).toBe(true);
  });

  test("installs this repository's mods: their files, not their tests", async () => {
    const run = await board(["install", "--yes", "--no-check"]);
    expect(run.code).toBe(0);
    const pulse = await snapshot(join(appHome, "mods", "board-pulse"));
    expect(Object.keys(pulse)).toContain("main.js");
    expect(Object.keys(pulse)).toContain("mod.json");
    expect(Object.keys(pulse)).toContain("lib/board-client.js");
    expect(Object.keys(pulse).some((p) => p.endsWith(".ts"))).toBe(false);
    expect(existsSync(join(appHome, "mods", "board-dev-feed"))).toBe(false);
    expect(existsSync(join(appHome, "mods", "dev-feed"))).toBe(false);
    for (const name of await readdir(DEFAULT_MODS_DIR)) {
      if (name.startsWith("board-")) expect(existsSync(join(appHome, "mods", name))).toBe(true);
    }
  });
});
