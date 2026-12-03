/** `board plan` and `board draft` (§9.1, §13.4) against a stand-in engine; the real one is in test/fake-runtime/plan.e2e.test.ts. */
import { afterEach, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import { main } from "./main.ts";

const ENV = { BOARD_URL: "http://127.0.0.1:7317", BOARD_TOKEN: "tok" };

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await removeDir(dir);
});

function cli(respond: (url: string, init: RequestInit) => Response, cwd = "/nowhere") {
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
    cwd,
    fetch: fetcher,
    out: (t: string) => out.push(t),
    err: (t: string) => err.push(t),
  };
  return { options, out, err, calls };
}

const RUN = { id: "r_1", node: "self", state: "working" };
const DRAFT = {
  id: "2026-12-01-health",
  project: "dash",
  run: "r_1",
  prompt: "Add a health check",
  created: "2026-12-01T12:00:00Z",
  tickets: [
    {
      ref: "health",
      type: "story",
      title: "Health",
      body: "",
      children: [
        { ref: "a", type: "task", title: "Endpoint", body: "" },
        { ref: "b", type: "task", title: "Docs", body: "", depends_on: ["a"], checked: false },
      ],
    },
  ],
};

test("board plan posts the prompt to the project", async () => {
  const t = cli(() => Response.json({ run: RUN }, { status: 201 }));
  expect(await main(["plan", "dash", "Add a health check"], t.options)).toBe(0);
  expect(t.calls).toEqual([
    {
      url: "http://127.0.0.1:7317/v1/projects/dash/plan",
      method: "POST",
      body: { prompt: "Add a health check" },
    },
  ]);
  expect(t.out).toEqual(["Started planning run r_1 on self; its draft will show up in the inbox"]);
});

test("board plan --prompt-file reads the prompt from a file", async () => {
  const dir = await tempDir();
  dirs.push(dir);
  await writeFile(join(dir, "prompt.md"), "Build the pulse\n\nwith badges\n");
  const t = cli(() => Response.json({ run: RUN }, { status: 201 }), dir);
  expect(await main(["plan", "dash", "--prompt-file", "prompt.md"], t.options)).toBe(0);
  expect(t.calls[0]?.body).toEqual({ prompt: "Build the pulse\n\nwith badges\n" });
});

test("board plan reports a run that failed to start and exits with 1", async () => {
  const t = cli(() =>
    Response.json({ run: { ...RUN, state: "failed", error: "fetch failed" } }, { status: 201 }),
  );
  expect(await main(["plan", "dash", "x"], t.options)).toBe(1);
  expect(t.err.join("\n")).toContain("planning run r_1 failed: fetch failed");
});

test("board plan needs a project and a prompt", async () => {
  for (const argv of [["plan"], ["plan", "dash"], ["plan", "dash", " "], ["plan", "a", "b", "c"]]) {
    const t = cli(() => Response.json({}));
    expect(await main(argv, t.options)).toBe(2);
    expect(t.calls).toEqual([]);
  }
});

test("board draft submit posts the file with the run token", async () => {
  const dir = await tempDir();
  dirs.push(dir);
  await writeFile(join(dir, "draft.json"), JSON.stringify({ tickets: DRAFT.tickets }));
  const t = cli(() => Response.json({ draft: DRAFT, run: RUN }, { status: 201 }), dir);
  expect(await main(["draft", "submit", "--file", "draft.json"], t.options)).toBe(0);
  expect(t.calls[0]).toEqual({
    url: "http://127.0.0.1:7317/v1/drafts",
    method: "POST",
    body: { tickets: DRAFT.tickets },
  });
  expect(t.out).toEqual(["Submitted draft 2026-12-01-health with 3 tickets"]);
});

test("board draft submit reports a file that isn't JSON, and the engine's problems", async () => {
  const dir = await tempDir();
  dirs.push(dir);
  await writeFile(join(dir, "draft.json"), "{ nope");
  const t = cli(() => Response.json({}), dir);
  expect(await main(["draft", "submit", "--file", "draft.json"], t.options)).toBe(1);
  expect(t.err.join("\n")).toContain("draft.json isn't valid JSON");
  expect(t.calls).toEqual([]);

  await writeFile(join(dir, "draft.json"), "{}");
  const refused = cli(
    () =>
      Response.json(
        {
          error: {
            code: "invalid_draft",
            message: "the draft is invalid",
            details: { problems: [{ field: "a.depends_on", message: "no ticket DASH-9" }] },
          },
        },
        { status: 400 },
      ),
    dir,
  );
  expect(await main(["draft", "submit", "--file", "draft.json"], refused.options)).toBe(1);
  expect(refused.err.join("\n")).toContain("a.depends_on: no ticket DASH-9");
});

test("board draft show prints the tree with its checkboxes", async () => {
  const t = cli(() => Response.json({ draft: DRAFT }));
  expect(await main(["draft", "show", DRAFT.id], t.options)).toBe(0);
  expect(t.calls[0]?.url).toBe(`http://127.0.0.1:7317/v1/drafts/${DRAFT.id}`);
  expect(t.out).toEqual([
    "Draft 2026-12-01-health (dash, run r_1)",
    "Prompt: Add a health check",
    "",
    "[x] story health: Health",
    "  [x] task a: Endpoint",
    "  [ ] task b: Docs  (after a)",
  ]);
});

test("board draft accept and discard", async () => {
  const tickets = [
    { key: "DASH-8", type: "story", title: "Health" },
    { key: "DASH-9", type: "task", title: "Endpoint" },
  ];
  const t = cli((_url, init) =>
    init.method === "DELETE"
      ? Response.json({ id: DRAFT.id, deleted: true })
      : Response.json({ draft: DRAFT.id, tickets }),
  );
  expect(await main(["draft", "accept", DRAFT.id], t.options)).toBe(0);
  expect(t.calls[0]).toMatchObject({
    url: `http://127.0.0.1:7317/v1/drafts/${DRAFT.id}/accept`,
    method: "POST",
    body: {},
  });
  expect(t.out).toEqual([
    `Accepted draft ${DRAFT.id}: created 2 tickets`,
    "  DASH-8  story  Health",
    "  DASH-9  task  Endpoint",
  ]);
  expect(await main(["draft", "discard", DRAFT.id], t.options)).toBe(0);
  expect(t.calls[1]).toMatchObject({ method: "DELETE" });
  expect(t.out.at(-1)).toBe(`Discarded draft ${DRAFT.id}`);
});

test("board draft accept --file sends the edited tickets", async () => {
  const dir = await tempDir();
  dirs.push(dir);
  await writeFile(join(dir, "edited.json"), JSON.stringify({ tickets: DRAFT.tickets }));
  const t = cli(() => Response.json({ draft: DRAFT.id, tickets: [] }), dir);
  expect(await main(["draft", "accept", DRAFT.id, "--file", "edited.json"], t.options)).toBe(0);
  expect(t.calls[0]?.body).toEqual({ tickets: DRAFT.tickets });
});
