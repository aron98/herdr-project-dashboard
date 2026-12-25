/**
 * The real start script (§4.5) finishing a self-update (§4.6), in the real
 * `sh`, with a pretend `hc` and pretend engines: shell scripts that play a
 * version of `board-engine`, including `--switch-back` and `--keep-switched`.
 * What those two really do is tested in packages/engine/update.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fakeProgram } from "../../test/fake-program.ts";
import { writeUpdateState } from "../engine/update/state.ts";
import { startScript } from "./commands/engine-install.ts";

/** `hc` with one engine terminal: `run` runs the engine in place, which says how it went. */
const FAKE_HC = `#!/bin/sh
d="$HOME/.hc"; mkdir -p "$d"
echo "$*" >> "$d/log"
case "$1" in
  kill) [ "$2" = board-engine ] && rm -f "$d/state"; exit 0 ;;
  run)
    while [ "$1" != -- ]; do shift; done; shift
    echo live > "$d/state"
    "$@" > "$d/output" 2>&1 || echo finished > "$d/state" ;;
  ls) [ -f "$d/state" ] && echo "{\\"state\\": \\"$(cat "$d/state")\\"}" ;;
  read) cat "$d/output" 2>/dev/null ;;
esac
exit 0
`;

const ID = "0.13.0 0.14.0 2026-12-10T08:00:00.000Z";
let home: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "board-start-"));
  await mkdir(join(home, ".local/bin"), { recursive: true });
  await fakeProgram(join(home, "hc"), FAKE_HC);
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const bin = (name = "board-engine") => join(home, ".local/bin", name);
const stateFile = () => join(home, ".local/state/herdr-board/update.json");
const read = (path: string) => readFile(join(home, path), "utf8").catch(() => "");

/** Installs a pretend engine; `start` is what it does when run without arguments. */
async function engine(version: string, name = "board-engine", start = ""): Promise<void> {
  await fakeProgram(
    bin(name),
    `#!/bin/sh
state="$HOME/.local/state/herdr-board/update.json"
case "$1" in
  --version) echo "${version} contract 2-2 data-format 2"; exit 0 ;;
  --switch-back)
    n=$(cat "$HOME/busy" 2>/dev/null || echo 0)
    if [ "$n" -gt 0 ]; then echo $((n - 1)) > "$HOME/busy"; echo "the data folder is locked"; exit 1; fi
    { echo "${version} back $2\${3:+ ($3)}"; cat; } >> "$HOME/switch-back"
    grep -v switching "$state" > "$state.new"; mv "$state.new" "$state"; exit 0 ;;
  --keep-switched) echo "${version}" >> "$HOME/keep"; grep -v switching "$state" > "$state.new"; mv "$state.new" "$state"; exit 0 ;;
esac
echo "${version} rules=$BOARD_ENGINE_UPDATE_RULES" >> "$HOME/ran"
${start}
echo "board-engine ${version} listening on http://127.0.0.1:7317/"
`,
  );
}

async function unfinished(): Promise<void> {
  const [from, to, at] = ID.split(" ") as [string, string, string];
  await writeUpdateState(stateFile(), {
    failed: [],
    items: [],
    switch: { id: ID, from, to, at, data_dir: "/data", head: null },
    switching: ID,
    // Written after it, as keys of a later engine are.
    other: 'x "switched": "no"',
  });
}

/** What a healthy new engine does: records it, as `UpdateService.healthy` writes it. */
const HEALTHY = `grep -v switching "$state" | sed 's/^{$/{\\
  "switched": "${ID}",/' > "$state.new"; mv "$state.new" "$state"`;

async function run(...args: string[]) {
  await writeFile(
    bin("board-engine-start"),
    startScript(join(home, "hc"), { waitS: 2, healthyS: 2, handoverS: 0 }),
  );
  const proc = Bun.spawn(["/bin/sh", bin("board-engine-start"), ...args], {
    env: { HOME: home, PATH: "/usr/bin:/bin" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

test("--update starts the new engine and is done once it is healthy", async () => {
  await engine("0.13.0", "board-engine.previous");
  await engine("0.14.0", "board-engine", HEALTHY);
  await unfinished();
  const result = await run("--update");
  expect(result).toMatchObject({ code: 0, stderr: "" });
  expect(result.stdout).toContain("board-engine was updated");
  expect(await read("ran")).toBe("0.14.0 rules=1\n");
  expect(await read("switch-back")).toBe("");
  // Its own terminal isn't ended from inside it.
  expect(await read(".hc/log")).not.toContain("board-update");
});

test("--update goes back when the new engine ends, with its output as the reason", async () => {
  await engine("0.13.0", "board-engine.previous");
  await engine("0.14.0", "board-engine", 'echo "cannot read the config"; exit 1');
  await unfinished();
  const result = await run("--update");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain("board-engine 0.13.0 listening on");
  expect(await read("ran")).toBe("0.14.0 rules=1\n0.13.0 rules=1\n");
  const back = await read("switch-back");
  expect(back).toStartWith(`0.13.0 back ${ID} (ran)\n`);
  expect(back).toContain("it ended: cannot read the config");
  expect(await Bun.file(bin("board-engine.previous")).exists()).toBe(false);
});

test("--update goes back when the new engine isn't healthy in time", async () => {
  await engine("0.13.0", "board-engine.previous");
  await engine("0.14.0");
  await unfinished();
  const result = await run("--update");
  expect(result.code).toBe(0);
  expect(await read("switch-back")).toContain("it wasn't healthy within 2 s: board-engine 0.14.0");
  expect(await read("ran")).toEndWith("0.13.0 rules=1\n");
});

test("--update goes back from an engine that says it is healthy and then ends", async () => {
  await engine("0.13.0", "board-engine.previous");
  await engine("0.14.0", "board-engine", `${HEALTHY}; exit 1`);
  await unfinished();
  expect((await run("--update")).code).toBe(0);
  expect(await read("switch-back")).toContain("it ended");
});

test("--update that herdr-core can't start the new engine for says that it never ran", async () => {
  await engine("0.13.0", "board-engine.previous");
  await engine("0.14.0");
  await unfinished();
  const hc = FAKE_HC.replace(
    "  run)\n",
    '  run)\n    [ -f "$d/tried" ] || { touch "$d/tried"; exit 1; }\n',
  );
  await fakeProgram(join(home, "hc"), hc);
  expect((await run("--update")).code).toBe(0);
  expect(await read("switch-back")).toBe(`0.13.0 back ${ID}\nherdr-core couldn't start it\n`);
  expect(await read("ran")).toBe("0.13.0 rules=1\n");
});

test("--update without a switch to finish touches nothing", async () => {
  await engine("0.13.0");
  const result = await run("--update");
  expect(result.code).toBe(1);
  expect(await read("ran")).toBe("");
  expect(await read(".hc/log")).toBe("");
});

test("a start that finds an unfinished switch (a reboot) goes back, and the next is a plain one", async () => {
  await engine("0.13.0", "board-engine.previous");
  await engine("0.14.0");
  await unfinished();
  expect((await run()).stdout).toContain("board-engine 0.13.0 listening on");
  expect(await read("switch-back")).toContain("the update was cut short");
  // The script an update left running is ended first.
  expect((await read(".hc/log")).split("\n").slice(0, 3)).toEqual([
    "keep board-update --off",
    "kill board-update",
    "rm board-update",
  ]);
  await rm(join(home, "switch-back"));
  expect((await run()).code).toBe(0);
  expect(await read("switch-back")).toBe("");
});

test("a power cut before the binaries were swapped: an older .previous stays where it is", async () => {
  await engine("0.12.0", "board-engine.previous");
  await engine("0.13.0");
  await unfinished();
  expect((await run()).stdout).toContain("board-engine 0.13.0 listening on");
  expect(await read("switch-back")).toStartWith(`0.13.0 back ${ID}\n`);
});

test("install's start (--installed) keeps the binary it put there", async () => {
  await engine("0.13.0", "board-engine.previous");
  await engine("0.14.0");
  await unfinished();
  expect((await run("--installed")).stdout).toContain("board-engine 0.14.0 listening on");
  expect(await read("keep")).toBe("0.14.0\n");
  expect(await read("switch-back")).toBe("");
});

test("with the previous binary gone, the one that is there starts", async () => {
  await engine("0.14.0");
  await unfinished();
  const result = await run();
  expect(result.stdout).toContain("board-engine 0.14.0 listening on");
  expect(result.stderr).toContain("0.13.0, which ran before the update, isn't there any more");
  expect(await read("keep")).toBe("0.14.0\n");
});

test("going back is tried again while the data folder is still held", async () => {
  await engine("0.13.0", "board-engine.previous");
  await engine("0.14.0");
  await unfinished();
  await writeFile(join(home, "busy"), "1\n");
  expect((await run()).code).toBe(0);
  expect(await read("switch-back")).toContain("0.13.0 back");
});
