import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Grant } from "@herdr-board/core";
import { Grants } from "./grants.ts";
import { removeDir, tempDir } from "./test-support.test-helpers.ts";

const GRANT: Grant = {
  sets: ["mail"],
  requested: ["mail", "push"],
  approved_at: "2026-12-01T12:00:00Z",
  asked: [{ set: "mail", by: "human" }],
};

let dir: string;
let path: string;
beforeEach(async () => {
  dir = await tempDir();
  path = join(dir, "grants.json");
});
afterEach(() => removeDir(dir));

test("a grant holds at once, is written, and is announced once per change", async () => {
  const seen: string[] = [];
  const grants = await Grants.load(path, (project, ticket) => seen.push(`${project}/${ticket}`));
  const written = grants.set("dash", "DASH-1", GRANT);
  expect(grants.get("dash", "DASH-1")).toEqual(GRANT);
  await written;
  await grants.set("dash", "DASH-1", GRANT);
  expect(seen).toEqual(["dash/DASH-1"]);
  expect((await Grants.load(path)).all()).toEqual([
    { project: "dash", ticket: "DASH-1", grant: GRANT },
  ]);
  await grants.set("dash", "DASH-1", undefined);
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({});
});

test("an invalid file is reported, never written over, and grants nothing", async () => {
  await writeFile(path, '{"dash": {"DASH-1": {"sets": []}}}');
  const grants = await Grants.load(path);
  expect(grants.all()).toEqual([]);
  expect(grants.problem()).toContain("runtime/grants.json can't be used");
  await grants.set("dash", "DASH-1", GRANT);
  expect(grants.get("dash", "DASH-1")).toEqual(GRANT);
  expect(await readFile(path, "utf8")).toBe('{"dash": {"DASH-1": {"sets": []}}}');
});
