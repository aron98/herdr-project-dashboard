/** `board review submit` (§8.2) against a stand-in engine; the real one is in test/fake-runtime/review.e2e.test.ts. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { main } from "./main.ts";

const ENV = { BOARD_URL: "http://127.0.0.1:7317/", BOARD_TOKEN: "tok" };
const REVIEW = { verdict: "pass", risk: "low", criteria: [], findings: [] };

let cwd: string;
beforeEach(async () => {
  cwd = await tempDir();
  await writeFile(join(cwd, "review.json"), JSON.stringify(REVIEW));
});
afterEach(async () => {
  await removeDir(cwd);
});

function cli(respond: () => Response) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: { url: string; init: RequestInit }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  }) as unknown as typeof fetch;
  const options = {
    env: ENV,
    home: "/nowhere",
    configDir: "/nowhere/.config/herdr-board",
    cwd,
    fetch: fetcher,
    out: (t: string) => out.push(t),
    err: (t: string) => err.push(t),
  };
  return { options, out, err, calls };
}

const answer = (review: Record<string, unknown>) => () =>
  Response.json({ ticket: { key: "DASH-1" }, run: {}, review: { ticket: "DASH-1", ...review } });

test("board review submit posts the file, relative to the current folder, with the run token", async () => {
  const t = cli(answer({ round: 1, verdict: "pass" }));
  expect(await main(["review", "submit", "DASH-1", "--file", "review.json"], t.options)).toBe(0);
  expect(t.calls[0]?.url).toBe("http://127.0.0.1:7317/v1/tickets/DASH-1/reviews");
  expect(t.calls[0]?.init.method).toBe("POST");
  expect(t.calls[0]?.init.headers).toMatchObject({ authorization: "Bearer tok" });
  expect(JSON.parse(t.calls[0]?.init.body as string)).toEqual(REVIEW);
  expect(t.out).toEqual(["Submitted review round 1 of DASH-1: pass"]);
});

test("board review submit shows why a pass became a reject; --json prints the answer", async () => {
  const note = "pass turned into reject: major finding: Hard-coded";
  const t = cli(answer({ round: 2, verdict: "reject", verdict_note: note }));
  expect(await main(["review", "submit", "DASH-1", "--file", "review.json"], t.options)).toBe(0);
  expect(t.out).toEqual(["Submitted review round 2 of DASH-1: reject", note]);

  const j = cli(answer({ round: 2, verdict: "reject" }));
  expect(
    await main(["--json", "review", "submit", "DASH-1", "--file", "review.json"], j.options),
  ).toBe(0);
  expect(JSON.parse(j.out[0] as string)).toMatchObject({ review: { round: 2 } });
});

test("board review submit reports the engine's error and exits with 1", async () => {
  const t = cli(() =>
    Response.json(
      { error: { code: "invalid_review", message: "the review is invalid: risk: Invalid option" } },
      { status: 400 },
    ),
  );
  expect(await main(["review", "submit", "DASH-1", "--file", "review.json"], t.options)).toBe(1);
  expect(t.err.join("\n")).toContain("risk: Invalid option");
});

test("a missing or invalid file is reported without calling the engine", async () => {
  await writeFile(join(cwd, "broken.json"), "{ nope");
  for (const file of ["missing.json", "broken.json"]) {
    const t = cli(answer({}));
    expect(await main(["review", "submit", "DASH-1", "--file", file], t.options)).toBe(1);
    expect(t.err.join("\n")).toContain(file);
    expect(t.calls).toEqual([]);
  }
});

test("board review needs submit, the key and --file", async () => {
  for (const argv of [
    ["review"],
    ["review", "send", "DASH-1"],
    ["review", "submit", "DASH-1"],
    ["review", "submit", "--file", "review.json"],
  ]) {
    const t = cli(answer({}));
    expect(await main(argv, t.options)).toBe(2);
    expect(t.calls).toEqual([]);
  }
});
