/** The engine's parts around a switch (spec §4.6). */
import { expect, test } from "bun:test";
import { type EnginePart, EngineParts } from "./work.ts";

/** Parts that note what they do; `broken` ones fail to start. */
function make(broken: Set<string>) {
  const did: string[] = [];
  const part = (name: string, first = false): EnginePart => ({
    name,
    first,
    start: () => {
      did.push(`+${name}`);
      if (broken.has(name)) throw new Error(`no ${name}`);
    },
    stop: async () => void did.push(`-${name}`),
  });
  const parts = new EngineParts([part("tracker", true), part("dispatcher"), part("sync")], {
    log: () => {},
    retryMs: 5,
  });
  return { did, parts };
}

async function until(check: () => boolean): Promise<void> {
  while (!check()) await Bun.sleep(1);
}

test("at the engine's start the first part that fails ends it", async () => {
  const { did, parts } = make(new Set(["dispatcher"]));
  await expect(parts.start()).rejects.toThrow("no dispatcher");
  expect(did).toEqual(["+tracker", "+dispatcher"]);
});

test("later a part that fails doesn't stop the others, is named, and is tried again", async () => {
  const broken = new Set(["dispatcher"]);
  const { did, parts } = make(broken);
  await parts.resume();
  expect(did).toEqual(["+tracker", "+dispatcher", "+sync"]);
  expect(parts.problems()).toEqual([{ part: "dispatcher", message: "no dispatcher" }]);
  broken.clear();
  await until(() => parts.problems().length === 0);
  expect(did.filter((d) => d !== "+dispatcher")).toEqual(["+tracker", "+sync"]);
  await parts.stop();
});

test("nothing starts before runs are reconciled", async () => {
  const broken = new Set(["tracker"]);
  const { did, parts } = make(broken);
  await parts.resume();
  expect(did).toEqual(["+tracker"]);
  broken.clear();
  await until(() => did.includes("+sync"));
  expect(parts.problems()).toEqual([]);
  await parts.stop();
});

test("a switch holds all but the first part, ends the retries, and goes on after", async () => {
  const broken = new Set(["sync"]);
  const { did, parts } = make(broken);
  await parts.resume();
  await parts.hold();
  did.length = 0;
  await Bun.sleep(20);
  expect(did).toEqual([]);
  expect(parts.problems()).toEqual([]);
  broken.clear();
  await parts.resume();
  expect(did).toEqual(["+dispatcher", "+sync"]);
  did.length = 0;
  await parts.stop();
  expect(did.at(-1)).toBe("-tracker");
});
