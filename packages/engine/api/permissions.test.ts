/**
 * A ticket's permission sets through the API (§5.2, §7.12, §13.3): the
 * person asks for sets when creating or editing a ticket, an implementation
 * run asks for them on a ticket it discovers, a set the config doesn't define
 * is refused (400 `unknown_permission_set`), and `/v1/health` names a
 * ticket that asks for one anyway (a hand edit).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { GlobalConfig, Health, Ticket } from "@herdr-board/core";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { DEFAULT_FEED_OPTIONS } from "./events.ts";
import { type ApiContext, apiRouter, createHandler } from "./server.ts";

const HUMAN = "human-token-0123456789";
const IMPLEMENTER = "implementer-token-0123456789";

const GLOBAL: GlobalConfig = {
  permissions: {
    registries: { network: ["registry.npmjs.org"] },
    mail: { skills: ["mail"], requires: ["mail"] },
  },
};

function ticketFile(key: string, extra = ""): string {
  return [
    "---",
    `key: ${key}`,
    "type: task",
    `title: Ticket ${key}`,
    "status: todo",
    extra,
    "created: 2026-11-30T10:00:00Z",
    "updated: 2026-11-30T10:00:00Z",
    "---",
    "",
  ]
    .filter((l) => l !== "")
    .join("\n");
}

let dir: string;
let store: Store;
let handle: (request: Request) => Promise<Response>;
let context: ApiContext;

beforeEach(async () => {
  dir = await tempDir();
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n',
  );
  await writeFile(join(dir, "projects/dash/tickets/DASH-1.md"), ticketFile("DASH-1"));
  await writeFile(
    join(dir, "projects/dash/tickets/DASH-2.md"),
    ticketFile(
      "DASH-2",
      "permissions:\n  - gpu\n  - { set: mail, by: 'agent:r_old', reason: Mail it }",
    ),
  );
  store = await Store.open({ dataDir: dir, watch: false, global: GLOBAL });
  await store.writeRun(
    {
      id: "r_impl",
      kind: "implement",
      project: "dash",
      ticket: "DASH-1",
      profile: "implementer",
      node: "self",
      terminal: "self/t1",
      worktree: "/home/dev/wt/DASH-1",
      branch: "board/DASH-1",
      state: "working",
      started_at: "2026-12-01T11:00:00Z",
      ended_at: null,
    },
    { token: IMPLEMENTER },
  );
  const clock = new Date("2026-12-01T12:00:00Z");
  context = { store, startedAt: clock, feed: DEFAULT_FEED_OPTIONS, now: () => clock };
  handle = createHandler(
    apiRouter(context),
    HUMAN,
    () => {},
    (t) => store.runOfToken(t),
  );
});

afterEach(async () => {
  await store.close();
  await removeDir(dir);
});

async function call(
  method: string,
  path: string,
  body?: unknown,
  token = HUMAN,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await handle(
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const ticketOf = (body: Record<string, unknown>) => body.ticket as Ticket;
const errorOf = (body: Record<string, unknown>) =>
  body.error as { code: string; message: string; details?: Record<string, unknown> };

describe("the person asks for sets", () => {
  test("a new ticket's sets are asked by human, with a reason if given", async () => {
    const created = await call("POST", "/v1/projects/dash/tickets", {
      title: "Install",
      type: "task",
      permissions: ["registries", { set: "mail", reason: "Mail the notes" }],
    });
    expect(created.status).toBe(201);
    expect(ticketOf(created.body).permissions).toEqual([
      { set: "registries", by: "human" },
      { set: "mail", by: "human", reason: "Mail the notes" },
    ]);
  });

  test("a set the config doesn't define is refused: 400 unknown_permission_set", async () => {
    const refused = await call("POST", "/v1/projects/dash/tickets", {
      title: "Install",
      type: "task",
      permissions: ["registries", "gpu", "default"],
    });
    expect(refused.status).toBe(400);
    expect(errorOf(refused.body)).toMatchObject({
      code: "unknown_permission_set",
      details: { sets: ["gpu", "default"] },
    });
  });

  test("an edit keeps who asked for the sets that stay, adds new ones as human and removes the rest", async () => {
    const edited = await call("PATCH", "/v1/tickets/DASH-2", {
      permissions: ["mail", "registries"],
    });
    expect(edited.status).toBe(200);
    expect(ticketOf(edited.body).permissions).toEqual([
      { set: "mail", by: "agent:r_old", reason: "Mail it" },
      { set: "registries", by: "human" },
    ]);
    const cleared = await call("PATCH", "/v1/tickets/DASH-2", { permissions: [] });
    expect(ticketOf(cleared.body).permissions).toBeUndefined();
  });

  test("permissions_add and permissions_remove change the sets as they are at the write", async () => {
    const added = await call("PATCH", "/v1/tickets/DASH-1", {
      permissions_add: [{ set: "registries", reason: "Install" }],
    });
    expect(added.status).toBe(200);
    expect(ticketOf(added.body).permissions).toEqual([
      { set: "registries", by: "human", reason: "Install" },
    ]);
    // A request made since the caller last read the ticket stays.
    await store.updateTicket(
      "dash",
      "DASH-1",
      (t) => ({
        ...t,
        permissions: [...(t.permissions ?? []), { set: "mail", by: "agent:r_impl" }],
      }),
      "agent:r_impl",
    );
    const dropped = await call("PATCH", "/v1/tickets/DASH-1", {
      permissions_remove: ["registries"],
      permissions_add: ["mail"],
    });
    expect(dropped.status).toBe(200);
    expect(ticketOf(dropped.body).permissions).toEqual([{ set: "mail", by: "agent:r_impl" }]);
    const missing = await call("PATCH", "/v1/tickets/DASH-1", { permissions_remove: ["gpu"] });
    expect(missing.status).toBe(400);
    expect(JSON.stringify(errorOf(missing.body).details)).toContain("DASH-1 doesn't ask for gpu");
    const unknown = await call("PATCH", "/v1/tickets/DASH-1", { permissions_add: ["gpu"] });
    expect(errorOf(unknown.body).code).toBe("unknown_permission_set");
    const mixed = await call("PATCH", "/v1/tickets/DASH-1", {
      permissions: [],
      permissions_add: ["registries"],
    });
    expect(mixed.status).toBe(400);
    expect(errorOf(mixed.body).code).toBe("invalid_ticket");
  });

  test("the person can't say someone else asked", async () => {
    const refused = await call("PATCH", "/v1/tickets/DASH-1", {
      permissions: [{ set: "mail", by: "agent:r_impl" }],
    });
    expect(refused.status).toBe(400);
    expect(errorOf(refused.body).code).toBe("invalid_ticket");
  });

  test("an unknown set a hand edit wrote stays through other edits", async () => {
    const edited = await call("PATCH", "/v1/tickets/DASH-2", { title: "Renamed" });
    expect(edited.status).toBe(200);
    expect(ticketOf(edited.body).permissions).toEqual([
      "gpu",
      { set: "mail", by: "agent:r_old", reason: "Mail it" },
    ]);
  });
});

describe("a run asks for sets on a ticket it discovers (§9.2)", () => {
  test("they are asked by the run, with its reason", async () => {
    const created = await call(
      "POST",
      "/v1/projects/dash/tickets",
      {
        title: "Mail the release notes",
        type: "task",
        discovered_from: "DASH-1",
        permissions: [{ set: "mail", reason: "The notes go out by mail" }],
      },
      IMPLEMENTER,
    );
    expect(created.status).toBe(201);
    expect(ticketOf(created.body).permissions).toEqual([
      { set: "mail", by: "agent:r_impl", reason: "The notes go out by mail" },
    ]);
  });

  test("never a set the config doesn't define", async () => {
    const refused = await call(
      "POST",
      "/v1/projects/dash/tickets",
      { title: "Mine", type: "task", discovered_from: "DASH-1", permissions: ["root"] },
      IMPLEMENTER,
    );
    expect(refused.status).toBe(400);
    expect(errorOf(refused.body).code).toBe("unknown_permission_set");
  });

  test("a run token can't edit a ticket's sets", async () => {
    const refused = await call(
      "PATCH",
      "/v1/tickets/DASH-1",
      { permissions: ["mail"] },
      IMPLEMENTER,
    );
    expect(refused.status).toBe(403);
  });
});

test("/v1/health names a ticket that asks for a set the config doesn't define", async () => {
  const health = (await call("GET", "/v1/health")).body as unknown as Health;
  expect(health.status).toBe("degraded");
  expect(health.problems.invalid_files).toContainEqual({
    path: "projects/dash/tickets/DASH-2.md",
    field: "permissions",
    message:
      "DASH-2 asks for unknown permission set gpu: its runs wait until config.toml defines it or the ticket stops asking",
  });
});

test("/v1/health doesn't name a done or cancelled ticket that asks for an unknown set", async () => {
  for (const [key, status] of [
    ["DASH-3", "done"],
    ["DASH-4", "cancelled"],
  ] as const) {
    await writeFile(
      join(dir, `projects/dash/tickets/${key}.md`),
      ticketFile(key, "permissions:\n  - gpu").replace("status: todo", `status: ${status}`),
    );
  }
  await store.close();
  store = await Store.open({ dataDir: dir, watch: false, global: GLOBAL });
  context.store = store;
  handle = createHandler(apiRouter(context), HUMAN, (error) => console.error(error));
  const health = (await call("GET", "/v1/health")).body as unknown as Health;
  const named = health.problems.invalid_files.filter((p) => p.field === "permissions");
  expect(named.map((p) => p.path)).toEqual(["projects/dash/tickets/DASH-2.md"]);
});
