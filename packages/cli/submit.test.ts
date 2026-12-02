/** `board submit` (§7.6) against a stand-in engine; the real one is in test/fake-runtime/dispatch.e2e.test.ts. */
import { expect, test } from "bun:test";
import { main } from "./main.ts";

const ENV = { BOARD_URL: "http://127.0.0.1:7317/", BOARD_TOKEN: "tok" };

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
    fetch: fetcher,
    out: (t: string) => out.push(t),
    err: (t: string) => err.push(t),
  };
  return { options, out, err, calls };
}

const OK = () =>
  Response.json({ ticket: { key: "DASH-1", status: "agent_review" }, commits: 1, run: {} });

test("board submit posts the summary with the run token from the environment", async () => {
  const t = cli(OK);
  expect(await main(["submit", "DASH-1", "--summary", "Did it"], t.options)).toBe(0);
  expect(t.calls[0]?.url).toBe("http://127.0.0.1:7317/v1/tickets/DASH-1/submit");
  expect(t.calls[0]?.init.method).toBe("POST");
  expect(t.calls[0]?.init.headers).toMatchObject({ authorization: "Bearer tok" });
  expect(JSON.parse(t.calls[0]?.init.body as string)).toEqual({ summary: "Did it" });
  expect(t.out).toEqual(["Submitted DASH-1: now agent_review (1 commit)"]);
});

test("board submit --json prints the engine's answer", async () => {
  const t = cli(OK);
  expect(await main(["--json", "submit", "DASH-1", "--summary=Did it"], t.options)).toBe(0);
  expect(JSON.parse(t.out[0] as string)).toMatchObject({ commits: 1 });
});

test("board submit reports the engine's error and exits with 1", async () => {
  const t = cli(() =>
    Response.json(
      { error: { code: "transition_rejected", message: "no commits beyond the base" } },
      { status: 409 },
    ),
  );
  expect(await main(["submit", "DASH-1", "--summary", "x"], t.options)).toBe(1);
  expect(t.err.join("\n")).toContain("no commits beyond the base");
});

test("board submit needs the key and a summary", async () => {
  for (const argv of [
    ["submit", "DASH-1"],
    ["submit", "--summary", "x"],
    ["submit", "DASH-1", "--summary", " "],
  ]) {
    const t = cli(OK);
    expect(await main(argv, t.options)).toBe(2);
    expect(t.calls).toEqual([]);
  }
});
