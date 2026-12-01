/** All `hc` calls live in the node runtime adapter (§4.4). */
import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dir, "../../..");
const ADAPTER = "packages/engine/runtime/";

/** Ways of running a program; outside the adapter, none may run `hc`. */
const RUNS_HC = [
  /\[\s*["'`]hc["'`]/, // an argv starting with "hc"
  /spawn\w*\(\s*["'`]hc\b/, // spawn("hc …")
  /\$`\s*hc\b/, // Bun.$`hc …`
  /exec\w*\(\s*["'`]hc\b/, // child_process.exec("hc …")
];

/** Ways of starting processes at all; in the adapter only the transport may. */
const SPAWNS = /Bun\.spawn|Bun\.\$|node:child_process|\bspawnSync\b/;

test("no code outside the adapter runs hc", async () => {
  const offenders: string[] = [];
  for await (const path of new Bun.Glob("packages/**/*.{ts,tsx,js}").scan({ cwd: ROOT })) {
    if (path.includes("node_modules") || path.startsWith(ADAPTER)) continue;
    const text = await readFile(join(ROOT, path), "utf8");
    if (RUNS_HC.some((pattern) => pattern.test(text))) offenders.push(path);
  }
  expect(offenders).toEqual([]);
});

test("inside the adapter, only the transport starts processes", async () => {
  const spawning: string[] = [];
  for await (const path of new Bun.Glob(`${ADAPTER}*.ts`).scan({ cwd: ROOT })) {
    if (path.endsWith(".test.ts")) continue;
    const text = await readFile(join(ROOT, path), "utf8");
    if (SPAWNS.test(text)) spawning.push(relative(ADAPTER, path));
  }
  expect(spawning).toEqual(["hc-transport.ts"]);
});
