/** The shell lines that change files on another machine (§4.7, §8.1). */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { removeDir, tempDir } from "../../engine/store/test-support.test-helpers.ts";
import { appendLineScript, replaceKeyScript } from "./hosts.ts";

let home: string;
let fakeBin: string;

beforeEach(async () => {
  home = await tempDir();
  fakeBin = join(home, "fakebin");
  await mkdir(fakeBin);
  // An rm -f that succeeds on a path under a file, as GNU rm does (BSD rm
  // fails), so a failure can't come from the last command alone.
  await writeFile(join(fakeBin, "rm"), '#!/bin/sh\n/bin/rm "$@" 2>/dev/null\nexit 0\n');
  await chmod(join(fakeBin, "rm"), 0o755);
});

afterEach(async () => {
  await removeDir(home);
});

function run(script: string) {
  const proc = Bun.spawnSync(["sh", "-s"], {
    cwd: home,
    stdin: new TextEncoder().encode(script),
    env: { HOME: home, PATH: `${fakeBin}:/usr/bin:/bin` },
  });
  return { code: proc.exitCode ?? 1, stderr: proc.stderr.toString() };
}

describe.each([
  ["replaceKeyScript", () => replaceKeyScript("restrict ssh-ed25519 AAAA new", "AAAA")],
  [
    "appendLineScript",
    () => appendLineScript(".ssh/authorized_keys", "ssh-ed25519 AAAA new", "AAAA"),
  ],
])("%s", (_name, script) => {
  test("writes the line, and exits 0", async () => {
    expect(run(script()).code).toBe(0);
    expect(await readFile(join(home, ".ssh", "authorized_keys"), "utf8")).toContain("AAAA new\n");
  });

  test("a write that fails exits non-zero, whatever the last command does", async () => {
    await writeFile(join(home, ".ssh"), "not a folder\n");
    const r = run(script());
    expect(r.code).not.toBe(0);
    expect(r.stderr).not.toBe("");
    expect(await readFile(join(home, ".ssh"), "utf8")).toBe("not a folder\n");
  });
});
