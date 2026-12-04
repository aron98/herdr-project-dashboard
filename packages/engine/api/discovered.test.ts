/**
 * Discovered tickets (§9.2, §13.3): an implementation run creates tickets
 * with `POST /v1/projects/:slug/tickets` and `discovered_from`. They start in
 * triage, a probable duplicate becomes a comment on the open ticket it
 * duplicates, and a run may discover at most `max_discovered_per_run`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Ticket } from "@herdr-board/core";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { DEFAULT_FEED_OPTIONS } from "./events.ts";
import { type ApiContext, apiRouter, createHandler } from "./server.ts";

const HUMAN = "human-token-0123456789";
const IMPLEMENTER = "implementer-token-0123456789";
const REVIEWER = "reviewer-token-0123456789";
const OTHER = "other-implementer-token-0123456789";
const STARTED = "2026-12-01T11:00:00Z";

function ticketFile(key: string, status: string, title: string, created = "2026-11-30T10:00:00Z") {
  return [
    "---",
    `key: ${key}`,
    "type: task",
    `title: ${title}`,
    `status: ${status}`,
    `created: ${created}`,
    `updated: ${created}`,
    "---",
    "## Acceptance criteria",
    "",
    "- [ ] Answers 200",
    "",
  ].join("\n");
}

const RUN_BASE = {
  project: "dash",
  node: "self",
  state: "working",
  terminal: "self/t1",
  started_at: STARTED,
  ended_at: null,
} as const;

let dir: string;
let store: Store;
let handle: (request: Request) => Promise<Response>;
let clock: Date;

async function open(settings = ""): Promise<void> {
  dir = await tempDir();
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await mkdir(join(dir, "projects/ops/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:example/dash.git"\n${settings}`,
  );
  await writeFile(
    join(dir, "projects/ops/project.toml"),
    'name = "Ops"\nkey_prefix = "OPS"\nrepo = "git@example.com:example/ops.git"\n',
  );
  const tickets: [string, string, string][] = [
    ["DASH-1", "in_progress", "Pulse drawer"],
    ["DASH-2", "todo", "Fix the login page"],
    ["DASH-3", "done", "Flaky store test"],
    ["DASH-4", "in_progress", "Another ticket"],
  ];
  for (const [key, status, title] of tickets) {
    await writeFile(join(dir, `projects/dash/tickets/${key}.md`), ticketFile(key, status, title));
  }
  store = await Store.open({ dataDir: dir, watch: false });
  await store.writeRun(
    {
      ...RUN_BASE,
      id: "r_impl",
      kind: "implement",
      ticket: "DASH-1",
      profile: "implementer",
      worktree: "/home/dev/wt/DASH-1",
      branch: "board/DASH-1",
    },
    { token: IMPLEMENTER },
  );
  await store.writeRun(
    {
      ...RUN_BASE,
      id: "r_other",
      kind: "implement",
      ticket: "DASH-4",
      profile: "implementer",
      worktree: "/home/dev/wt/DASH-4",
      branch: "board/DASH-4",
    },
    { token: OTHER },
  );
  await store.writeRun(
    {
      ...RUN_BASE,
      id: "r_rev",
      kind: "review",
      ticket: "DASH-1",
      profile: "reviewer",
      worktree: "/home/dev/wt/DASH-1-review",
      branch: "board/DASH-1",
    },
    { token: REVIEWER },
  );
  clock = new Date("2026-12-01T12:00:00Z");
  const context: ApiContext = {
    store,
    startedAt: clock,
    feed: DEFAULT_FEED_OPTIONS,
    now: () => clock,
  };
  handle = createHandler(
    apiRouter(context),
    HUMAN,
    () => {},
    (t) => store.runOfToken(t),
  );
}

afterEach(async () => {
  await store.close();
  await removeDir(dir);
});

async function call(
  path: string,
  token: string,
  body: unknown = undefined,
  method = "POST",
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

function discover(title: string, extra: Record<string, unknown> = {}, token = IMPLEMENTER) {
  return call("/v1/projects/dash/tickets", token, {
    type: "bug",
    title,
    discovered_from: "DASH-1",
    ...extra,
  });
}

const errorCode = (body: Record<string, unknown>) => (body.error as { code: string }).code;
const ticketOf = (body: Record<string, unknown>) => body.ticket as Ticket;

describe("creating a discovered ticket", () => {
  beforeEach(() => open());

  test("starts in triage whatever the request says, linked and committed as the run", async () => {
    const { status, body } = await discover("Cache is never invalidated", {
      status: "refined",
      body: "Seen while working on the pulse drawer.\n",
    });
    expect(status).toBe(201);
    expect(body.duplicate).toBe(false);
    expect(ticketOf(body)).toMatchObject({
      key: "DASH-5",
      type: "bug",
      title: "Cache is never invalidated",
      status: "triage",
      discovered_from: "DASH-1",
      body: "Seen while working on the pulse drawer.\n",
      created: clock.toISOString(),
    });
    expect(store.ticket("dash", "DASH-5")?.status).toBe("triage");

    await store.commit();
    const log = Bun.spawnSync(["git", "-C", dir, "log", "-1", "--format=%B"]).stdout.toString();
    expect(log).toContain("agent:r_impl");
  });

  test("raises a triage inbox item (§11)", async () => {
    await discover("Cache is never invalidated");
    const { body } = await call("/v1/inbox", HUMAN, undefined, "GET");
    const items = body.items as { kind: string; ticket: string }[];
    expect(items).toContainEqual(expect.objectContaining({ kind: "triage", ticket: "DASH-5" }));
  });

  test("an invalid ticket is a 400 and uses up no key", async () => {
    const { status, body } = await discover("Bad", { type: "saga" });
    expect(status).toBe(400);
    expect(errorCode(body)).toBe("invalid_ticket");
    expect(ticketOf((await discover("Good")).body).key).toBe("DASH-5");
  });

  test("a field that isn't editable is refused", async () => {
    const { status, body } = await discover("Sneaky", { schedule: "weekly" });
    expect(status).toBe(400);
    expect(errorCode(body)).toBe("invalid_ticket");
  });
});

describe("who may discover tickets", () => {
  beforeEach(() => open());

  test("a run token needs discovered_from", async () => {
    const { status, body } = await call("/v1/projects/dash/tickets", IMPLEMENTER, {
      title: "Plain ticket",
    });
    expect(status).toBe(400);
    expect(errorCode(body)).toBe("invalid_ticket");
    expect(store.tickets("dash")).toHaveLength(4);
  });

  test("discovered_from must be the run's own ticket", async () => {
    const { status, body } = await discover("From elsewhere", { discovered_from: "DASH-4" });
    expect(status).toBe(403);
    expect(errorCode(body)).toBe("run_token_refused");
  });

  test("only in the run's own project", async () => {
    const { status, body } = await call("/v1/projects/ops/tickets", IMPLEMENTER, {
      title: "Elsewhere",
      discovered_from: "DASH-1",
    });
    expect(status).toBe(403);
    expect(errorCode(body)).toBe("run_token_refused");
  });

  test("a review run can't create tickets", async () => {
    const { status, body } = await discover("From a reviewer", {}, REVIEWER);
    expect(status).toBe(403);
    expect(errorCode(body)).toBe("run_token_refused");
    expect(store.tickets("dash")).toHaveLength(4);
  });

  test("the person can't set discovered_from, and still creates tickets as before", async () => {
    const refused = await call("/v1/projects/dash/tickets", HUMAN, {
      title: "Mine",
      discovered_from: "DASH-1",
    });
    expect(refused.status).toBe(400);
    expect(errorCode(refused.body)).toBe("invalid_ticket");

    const created = await call("/v1/projects/dash/tickets", HUMAN, { type: "task", title: "Mine" });
    expect(created.status).toBe(201);
    expect(ticketOf(created.body)).toMatchObject({ key: "DASH-5", status: "todo" });
    expect(created.body.duplicate).toBeUndefined();
  });
});

describe("the duplicate rule", () => {
  beforeEach(() => open());

  test("a probable duplicate of an open ticket becomes a comment on it", async () => {
    const { status, body } = await discover("fix: THE login-page!", {
      body: "Breaks on Safari.\n\n## Acceptance criteria\n\n- [ ] Works on Safari\n",
    });
    expect(status).toBe(200);
    expect(body.duplicate).toBe(true);
    const existing = ticketOf(body);
    expect(existing.key).toBe("DASH-2");
    expect(existing.status).toBe("todo");
    expect(existing.updated).toBe(clock.toISOString());
    expect(existing.body).toContain("## Comments");
    expect(existing.body).toContain(`### ${clock.toISOString()}: DASH-1 (run r_impl)`);
    expect(existing.body).toContain("> **fix: THE login-page!**");
    expect(existing.body).toContain("> Breaks on Safari.");
    // The comment leaves the ticket's own checklist alone.
    expect(body.criteria).toEqual([{ text: "Answers 200", checked: false }]);
    // No ticket was created, and no key used up.
    expect(store.tickets("dash")).toHaveLength(4);
    expect(ticketOf((await discover("Something new")).body).key).toBe("DASH-5");

    await store.commit();
    const log = Bun.spawnSync(["git", "-C", dir, "log", "--format=%B"]).stdout.toString();
    expect(log).toContain("agent:r_impl");
  });

  test("a second duplicate adds a second comment under the same heading", async () => {
    await discover("Fix the login page");
    clock = new Date("2026-12-01T12:05:00Z");
    const { body } = await discover("Fix the login page");
    const text = ticketOf(body).body;
    expect(text.match(/## Comments/g)).toHaveLength(1);
    expect(text.match(/^### /gm)).toHaveLength(2);
  });

  test("a ticket discovered earlier in the run is a duplicate too", async () => {
    expect((await discover("Cache is never invalidated")).status).toBe(201);
    const again = await discover("Cache is never  invalidated.");
    expect(again.status).toBe(200);
    expect(ticketOf(again.body).key).toBe("DASH-5");
  });

  test("a duplicate closed before its comment is written creates the ticket instead", async () => {
    // The person closes DASH-2 between the duplicate check and the comment.
    const update = store.updateTicket.bind(store);
    let raced = false;
    store.updateTicket = async (slug, key, change, author) => {
      if (!raced && key === "DASH-2") {
        raced = true;
        await update(slug, key, (t) => ({ ...t, status: "done" }), "human");
      }
      return update(slug, key, change, author);
    };
    const { status, body } = await discover("Fix the login page");
    expect(raced).toBe(true);
    expect(status).toBe(201);
    expect(body.duplicate).toBe(false);
    expect(ticketOf(body).key).toBe("DASH-5");
    expect(store.ticket("dash", "DASH-2")?.body).not.toContain("## Comments");
  });

  test("a done ticket with the same title is no duplicate", async () => {
    const { status, body } = await discover("Flaky store test");
    expect(status).toBe(201);
    expect(ticketOf(body)).toMatchObject({ key: "DASH-5", status: "triage" });
  });

  test("two requests at once: one ticket, one comment", async () => {
    const answers = await Promise.all([discover("Race me"), discover("race me")]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 201]);
    expect(store.tickets("dash").filter((t) => t.title.toLowerCase() === "race me")).toHaveLength(
      1,
    );
  });
});

describe("max_discovered_per_run", () => {
  test("the default allows 5, then a 409", async () => {
    await open();
    for (let i = 1; i <= 5; i++) expect((await discover(`Finding ${i}`)).status).toBe(201);
    const { status, body } = await discover("Finding 6");
    expect(status).toBe(409);
    expect(errorCode(body)).toBe("discovery_limit_reached");
    expect(body.error).toMatchObject({ details: { run: "r_impl", limit: 5 } });
    expect(store.tickets("dash")).toHaveLength(9);
  });

  test("the project's setting wins, and duplicates don't count", async () => {
    await open("max_discovered_per_run = 2\n");
    expect((await discover("Finding 1")).status).toBe(201);
    expect((await discover("Fix the login page")).status).toBe(200);
    expect((await discover("Finding 2")).status).toBe(201);
    expect((await discover("Finding 3")).status).toBe(409);
    // A duplicate is still added as a comment once the limit is reached.
    expect((await discover("Finding 1")).status).toBe(200);
  });

  test("0 allows none", async () => {
    await open("max_discovered_per_run = 0\n");
    const { status, body } = await discover("Finding 1");
    expect(status).toBe(409);
    expect(errorCode(body)).toBe("discovery_limit_reached");
  });

  test("the limit is per run: an earlier run's discoveries and other tickets' don't count", async () => {
    await open("max_discovered_per_run = 1\n");
    // Discovered from DASH-1 before this run started (an earlier run).
    await writeFile(
      join(dir, "projects/dash/tickets/DASH-9.md"),
      ticketFile("DASH-9", "triage", "Earlier finding", "2026-12-01T10:00:00Z").replace(
        "status: triage",
        "status: triage\ndiscovered_from: DASH-1",
      ),
    );
    await store.processEdits([join(dir, "projects/dash/tickets/DASH-9.md")]);
    expect(store.ticket("dash", "DASH-9")?.discovered_from).toBe("DASH-1");
    expect((await discover("Finding 1")).status).toBe(201);
    expect((await discover("Finding 2")).status).toBe(409);
    // Another run has its own budget.
    const other = await call("/v1/projects/dash/tickets", OTHER, {
      type: "bug",
      title: "Other finding",
      discovered_from: "DASH-4",
    });
    expect(other.status).toBe(201);
  });

  test("the count survives a restart of the engine", async () => {
    await open("max_discovered_per_run = 1\n");
    expect((await discover("Finding 1")).status).toBe(201);
    await store.close();
    store = await Store.open({ dataDir: dir, watch: false });
    const context: ApiContext = {
      store,
      startedAt: clock,
      feed: DEFAULT_FEED_OPTIONS,
      now: () => clock,
    };
    handle = createHandler(
      apiRouter(context),
      HUMAN,
      () => {},
      (t) => store.runOfToken(t),
    );
    expect((await discover("Finding 2")).status).toBe(409);
  });
});
