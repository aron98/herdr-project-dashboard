/** `board ticket new --discovered-from` (§9.2, §13.4) against a stand-in engine; the engine's side is in packages/engine/api/discovered.test.ts. */
import { expect, test } from "bun:test";
import { main } from "./main.ts";

const ENV = { BOARD_URL: "http://127.0.0.1:7317", BOARD_TOKEN: "run-tok" };

function cli(respond: (url: string, init: RequestInit) => Response) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: { url: string; method: string; body: unknown }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      method: init.method as string,
      body: init.body === undefined ? undefined : JSON.parse(init.body as string),
    });
    return respond(url, init);
  }) as unknown as typeof fetch;
  const options = {
    env: ENV,
    home: "/nowhere",
    configDir: "/nowhere/.config/herdr-board",
    cwd: "/nowhere",
    fetch: fetcher,
    out: (t: string) => out.push(t),
    err: (t: string) => err.push(t),
  };
  return { options, out, err, calls };
}

const CREATED = {
  project: "dash",
  duplicate: false,
  ticket: { key: "DASH-9", title: "Typo", status: "triage" },
};

test("finds the project from the ticket it was discovered from", async () => {
  const c = cli((_url, init) =>
    init.method === "GET"
      ? Response.json({ project: "dash", ticket: { key: "DASH-1" } })
      : Response.json(CREATED, { status: 201 }),
  );
  const argv = ["ticket", "new", "--discovered-from", "DASH-1", "--title", "Typo", "--type", "bug"];
  expect(await main(argv, c.options)).toBe(0);
  expect(c.calls.map((x) => [x.method, x.url])).toEqual([
    ["GET", "http://127.0.0.1:7317/v1/tickets/DASH-1"],
    ["POST", "http://127.0.0.1:7317/v1/projects/dash/tickets"],
  ]);
  expect(c.calls[1]?.body).toEqual({ type: "bug", title: "Typo", discovered_from: "DASH-1" });
  expect(c.out).toEqual(["Created DASH-9 in triage"]);
});

test("with the project given, posts straight to it", async () => {
  const c = cli(() => Response.json(CREATED, { status: 201 }));
  const argv = ["ticket", "new", "dash", "--discovered-from", "DASH-1", "--title", "Typo"];
  expect(await main(argv, c.options)).toBe(0);
  expect(c.calls.map((x) => [x.method, x.url])).toEqual([
    ["POST", "http://127.0.0.1:7317/v1/projects/dash/tickets"],
  ]);
  expect(c.calls[0]?.body).toEqual({ type: "task", title: "Typo", discovered_from: "DASH-1" });
});

test("says when the ticket was added to a duplicate as a comment", async () => {
  const c = cli(() =>
    Response.json({ project: "dash", duplicate: true, ticket: { key: "DASH-2", status: "todo" } }),
  );
  const argv = ["ticket", "new", "dash", "--discovered-from", "DASH-1", "--title", "Login"];
  expect(await main(argv, c.options)).toBe(0);
  expect(c.out).toEqual(["DASH-2 has the same title; added as a comment to it"]);
});

test("the limit's refusal is reported", async () => {
  const c = cli(() =>
    Response.json(
      {
        error: {
          code: "discovery_limit_reached",
          message: "run r_1 has discovered 5 tickets, its limit (max_discovered_per_run = 5)",
        },
      },
      { status: 409 },
    ),
  );
  const argv = ["ticket", "new", "dash", "--discovered-from", "DASH-1", "--title", "More"];
  expect(await main(argv, c.options)).not.toBe(0);
  expect(c.err.join("\n")).toContain("max_discovered_per_run = 5");
});

test("without --discovered-from the project is still required", async () => {
  const c = cli(() => Response.json(CREATED));
  expect(await main(["ticket", "new", "--title", "X"], c.options)).toBe(2);
  expect(c.err.join("\n")).toContain("missing the project");
  expect(c.calls).toEqual([]);
});
