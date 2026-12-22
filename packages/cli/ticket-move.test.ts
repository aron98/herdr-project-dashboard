/** `board ticket move` (§13.4) against a stand-in engine: the move, and the warnings of its integration (§8.5). */
import { expect, test } from "bun:test";
import { main } from "./main.ts";

const WARNING = "the local main of /srv/dash on gpu-box has commits of its own";

async function move(answer: Record<string, unknown>, ...flags: string[]) {
  const out: string[] = [];
  const posted: { url: string; body: unknown }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    if (init.method === "GET") {
      return Response.json({ project: "dash", ticket: { key: "DASH-1", status: "human_review" } });
    }
    posted.push({ url, body: JSON.parse(init.body as string) });
    return Response.json({
      project: "dash",
      ticket: { key: "DASH-1", status: "done" },
      ...answer,
    });
  }) as unknown as typeof fetch;
  const code = await main([...flags, "ticket", "move", "DASH-1", "done"], {
    env: { BOARD_URL: "http://127.0.0.1:7317", BOARD_TOKEN: "human-tok" },
    home: "/nowhere",
    configDir: "/nowhere/.config/herdr-board",
    cwd: "/nowhere",
    fetch: fetcher,
    out: (t: string) => out.push(t),
    err: (t: string) => out.push(t),
  });
  expect(code).toBe(0);
  expect(posted).toEqual([
    { url: "http://127.0.0.1:7317/v1/tickets/DASH-1/transition", body: { to: "done" } },
  ]);
  return out;
}

test("prints the move, and nothing more without warnings", async () => {
  expect(await move({})).toEqual(["DASH-1: human_review → done"]);
});

test("prints each warning of a move that went through", async () => {
  expect(await move({ warnings: [{ message: WARNING }, { message: "look there" }] })).toEqual([
    "DASH-1: human_review → done",
    `! ${WARNING}`,
    "! look there",
  ]);
});

test("--json keeps the warnings in the answer", async () => {
  const out = await move({ warnings: [{ message: WARNING }] }, "--json");
  expect(JSON.parse(out.join("\n"))).toMatchObject({ warnings: [{ message: WARNING }] });
});
