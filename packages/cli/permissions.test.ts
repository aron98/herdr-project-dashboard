/**
 * `board permissions` and the ticket commands' `--permission`,
 * `--no-permission` and `--reason` (§7.12, §13.4), against a stand-in engine.
 */
import { expect, test } from "bun:test";
import { main } from "./main.ts";

const ENV = { BOARD_URL: "http://127.0.0.1:7317/", BOARD_TOKEN: "tok" };

interface Call {
  method: string;
  path: string;
  body: unknown;
}

function cli(respond: (call: Call) => Response) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const call = {
      method: init.method ?? "GET",
      path: new URL(url).pathname,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
    };
    calls.push(call);
    return respond(call);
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

const SETS = [
  {
    name: "default",
    builtin: true,
    description: "What every implementation run gets",
    read: [],
    write: [],
    network: [],
    skills: [],
    secrets: [],
    git_push: false,
    requires: [],
    approved_by: [],
  },
  {
    name: "registries",
    builtin: false,
    description: "Install dependencies",
    read: [],
    write: ["~/.bun/install/cache"],
    network: ["registry.npmjs.org"],
    skills: [],
    secrets: [],
    git_push: false,
    requires: [],
    approved_by: ["dash"],
  },
  {
    name: "push",
    builtin: false,
    description: "",
    read: [],
    write: [],
    network: [],
    skills: [],
    secrets: [],
    git_push: true,
    requires: [],
    approved_by: [],
  },
];

const TICKET = {
  key: "DASH-4",
  type: "task",
  title: "Install",
  status: "refined",
  permissions: [{ set: "mail", by: "agent:r_1", reason: "Mail" }, "registries"],
  created: "2026-12-01T10:00:00Z",
  updated: "2026-12-01T10:00:00Z",
  body: "",
};

test("board permissions lists each set, what it adds and who pre-approves it", async () => {
  const t = cli(() => Response.json({ sets: SETS }));
  expect(await main(["permissions"], t.options)).toBe(0);
  expect(t.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /v1/permissions"]);
  expect(t.out).toEqual([
    "default (built in)  What every implementation run gets",
    "",
    "registries  Install dependencies",
    "  write (shared with the node): ~/.bun/install/cache",
    "  network: registry.npmjs.org",
    "  pre-approved by: dash",
    "",
    "push  ",
    "  git push: to the project's SSH remote",
    "  pre-approved by: no project",
  ]);
  const j = cli(() => Response.json({ sets: SETS }));
  expect(await main(["--json", "permissions"], j.options)).toBe(0);
  expect(JSON.parse(j.out[0] as string)).toEqual({ sets: SETS });
});

test("board ticket new --permission asks for sets; --reason only with --discovered-from", async () => {
  const t = cli(() => Response.json({ project: "dash", ticket: TICKET }, { status: 201 }));
  expect(
    await main(
      [
        "ticket",
        "new",
        "dash",
        "--title",
        "Install",
        "--permission",
        "registries",
        "--permission",
        "mail",
      ],
      t.options,
    ),
  ).toBe(0);
  expect(t.calls[0]?.body).toMatchObject({ permissions: ["registries", "mail"] });

  const d = cli((call) =>
    call.method === "GET"
      ? Response.json({ project: "dash", ticket: TICKET })
      : Response.json({ project: "dash", ticket: TICKET }, { status: 201 }),
  );
  expect(
    await main(
      [
        "ticket",
        "new",
        "--discovered-from",
        "DASH-4",
        "--title",
        "Mail",
        "--permission",
        "mail",
        "--reason",
        "The notes go out by mail",
      ],
      d.options,
    ),
  ).toBe(0);
  expect(d.calls.at(-1)?.body).toMatchObject({
    discovered_from: "DASH-4",
    permissions: [{ set: "mail", reason: "The notes go out by mail" }],
  });

  const r = cli(() => Response.json({}));
  expect(
    await main(
      ["ticket", "new", "dash", "--title", "X", "--permission", "mail", "--reason", "y"],
      r.options,
    ),
  ).toBe(2);
  expect(r.calls).toEqual([]);
});

test("board ticket edit adds and drops sets, keeping the rest", async () => {
  const t = cli((call) =>
    Response.json({ project: "dash", ticket: TICKET, ...(call.body ? {} : {}) }),
  );
  expect(
    await main(
      ["ticket", "edit", "DASH-4", "--permission", "push", "--no-permission", "registries"],
      t.options,
    ),
  ).toBe(0);
  // One PATCH that adds and drops, so the engine applies it to the ticket as it is then.
  expect(t.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["PATCH /v1/tickets/DASH-4"]);
  expect(t.calls[0]?.body).toEqual({
    permissions_add: ["push"],
    permissions_remove: ["registries"],
  });

  const missing = cli(() =>
    Response.json(
      {
        error: {
          code: "invalid_ticket",
          message: "the ticket is invalid",
          details: {
            problems: [{ field: "permissions_remove", message: "DASH-4 doesn't ask for gpu" }],
          },
        },
      },
      { status: 400 },
    ),
  );
  expect(await main(["ticket", "edit", "DASH-4", "--no-permission", "gpu"], missing.options)).toBe(
    1,
  );
  expect(missing.err.join("\n")).toContain("DASH-4 doesn't ask for gpu");
});

test("board ticket show lists the sets the ticket asks for", async () => {
  const t = cli(() => Response.json({ project: "dash", ticket: TICKET, entered_at: null }));
  expect(await main(["ticket", "show", "DASH-4"], t.options)).toBe(0);
  expect(t.out).toContain("permissions: mail, registries");
});

test("board permissions approve and refuse sign off all sets, or those named", async () => {
  const t = cli((call) =>
    Response.json(call.path.endsWith("approve") ? { approved: ["mail"] } : { refused: ["push"] }),
  );
  expect(await main(["permissions", "approve", "DASH-4"], t.options)).toBe(0);
  expect(await main(["permissions", "refuse", "DASH-4", "push"], t.options)).toBe(0);
  expect(t.calls).toEqual([
    { method: "POST", path: "/v1/tickets/DASH-4/permissions/approve", body: {} },
    { method: "POST", path: "/v1/tickets/DASH-4/permissions/refuse", body: { sets: ["push"] } },
  ]);
  expect(t.out).toEqual(["Approved mail for DASH-4's next run.", "Refused push for DASH-4."]);
  const r = cli(() =>
    Response.json({ error: { code: "needs_sandbox", message: "no sandbox" } }, { status: 409 }),
  );
  expect(await main(["permissions", "approve", "DASH-4"], r.options)).toBe(1);
  expect(r.err.join()).toContain("Couldn't approve DASH-4's permissions: no sandbox");
  expect(await main(["permissions", "approve"], t.options)).toBe(2);
});

test("board permissions request asks for the run's own ticket", async () => {
  let granted = false;
  const t = cli(() => Response.json({ granted, requested: granted ? [] : ["mail"] }));
  const options = { ...t.options, env: { ...ENV, BOARD_TICKET: "DASH-4" } };
  const line = ["permissions", "request", "mail", "--reason", "Mail the notes"];
  expect(await main(line, options)).toBe(0);
  expect(t.calls).toEqual([
    {
      method: "POST",
      path: "/v1/tickets/DASH-4/permissions/request",
      body: { sets: ["mail"], reason: "Mail the notes" },
    },
  ]);
  expect(t.out[0]).toContain("This run is over: stop here.");
  granted = true;
  expect(await main(line, options)).toBe(0);
  expect(t.out[1]).toBe("This run has mail already: go on.");
  expect(await main(["permissions", "request", "mail"], options)).toBe(2);
  expect(await main(["permissions", "request", "--reason", "x"], options)).toBe(2);
  // Outside a run there is no ticket to ask for.
  expect(await main(line, t.options)).toBe(1);
  expect(t.calls.length).toBe(2);
});
