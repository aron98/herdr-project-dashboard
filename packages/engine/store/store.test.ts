import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Ticket } from "@herdr-board/core";
import { TEMP_SUFFIX } from "./atomic.ts";
import { GLOBAL_WORKFLOW_FILE } from "./load.ts";
import { Store, UnknownProjectError } from "./store.ts";
import { removeDir, tempDir } from "./test-support.test-helpers.ts";

const PROJECT = 'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n';

function ticketText(key: string, extra = ""): string {
  return `---
key: ${key}
type: task       # a comment to keep
title: Do ${key}
status: backlog
${extra}created: 2026-11-29T16:40:00Z
updated: 2026-11-29T16:40:00Z
---

## Description

Body of ${key}.
`;
}

const SCHEDULE = `---
id: weekly-deps
cron: "0 6 * * 1"
timezone: Europe/Berlin
spawn_into: refined
template:
  type: task
  title: Update dependencies
---
Body.
`;

let dir: string;
let store: Store | undefined;
beforeEach(async () => {
  dir = await tempDir();
});
afterEach(async () => {
  await store?.close();
  store = undefined;
  await removeDir(dir);
});

async function put(path: string, text: string): Promise<void> {
  await mkdir(join(dir, path, ".."), { recursive: true });
  await writeFile(join(dir, path), text);
}

async function open(): Promise<Store> {
  await store?.close();
  store = await Store.open({ dataDir: dir });
  return store;
}

describe("Store.open: the data folder", () => {
  test("lays out an empty folder", async () => {
    const empty = join(dir, "data");
    store = await Store.open({ dataDir: empty });
    expect(await readFile(join(empty, ".gitignore"), "utf8")).toBe(
      "runtime/\n.*.board-tmp\n.*.sw?\n*~\n.#*\n#*#\n",
    );
    expect(await Bun.file(join(empty, "runtime", "engine.lock")).exists()).toBe(true);
    expect(store.projects()).toEqual([]);
    expect(store.problems()).toEqual([]);
  });

  test("keeps an existing .gitignore and adds its lines only once", async () => {
    await put(".gitignore", "*.swp");
    await open();
    await open();
    expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe(
      "*.swp\nruntime/\n.*.board-tmp\n.*.sw?\n*~\n.#*\n#*#\n",
    );
  });

  test("recognises other spellings of runtime/ in .gitignore", async () => {
    await put(".gitignore", "/runtime\n");
    await open();
    expect(await readFile(join(dir, ".gitignore"), "utf8")).toBe(
      "/runtime\n.*.board-tmp\n.*.sw?\n*~\n.#*\n#*#\n",
    );
  });

  test("removes temporary files left by an interrupted write", async () => {
    await put("projects/dash/project.toml", PROJECT);
    await put(`projects/dash/tickets/.DASH-1.md.ab${TEMP_SUFFIX}`, "---\nkey: DA");
    const s = await open();
    expect(
      await Bun.file(join(dir, `projects/dash/tickets/.DASH-1.md.ab${TEMP_SUFFIX}`)).exists(),
    ).toBe(false);
    expect(s.problems()).toEqual([]);
  });
});

describe("Store.open: loading projects", () => {
  test("a key_prefix changed while the engine was stopped is caught by the tickets' keys", async () => {
    await put("projects/dash/project.toml", PROJECT.replace('"DASH"', '"DB"'));
    await put("projects/dash/tickets/DASH-1.md", ticketText("DASH-1"));
    await put("projects/dash/tickets/DASH-2.md", ticketText("DASH-2"));
    const s = await open();
    expect(s.project("dash")).toBeUndefined();
    expect(s.problems()).toEqual([
      {
        path: "projects/dash/project.toml",
        field: "key_prefix",
        message:
          "key_prefix can't change: it is DASH, which begins every ticket's key; put it back",
      },
    ]);
    // Put back, the project loads with its tickets.
    await put("projects/dash/project.toml", PROJECT);
    const again = await open();
    expect(again.project("dash")?.key_prefix).toBe("DASH");
    expect(again.tickets("dash").map((t) => t.key)).toEqual(["DASH-1", "DASH-2"]);
    expect(again.problems()).toEqual([]);
  });

  test("a ticket file of another prefix beside the project's own is that file's problem alone", async () => {
    await put("projects/dash/project.toml", PROJECT);
    await put("projects/dash/tickets/DASH-1.md", ticketText("DASH-1"));
    await put("projects/dash/tickets/OPS-1.md", ticketText("OPS-1"));
    const s = await open();
    expect(s.project("dash")?.key_prefix).toBe("DASH");
    expect(s.problems().map((p) => p.path)).toEqual(["projects/dash/tickets/OPS-1.md"]);
  });

  test("loads every project with its workflow, tickets and schedules", async () => {
    await put("projects/dash/project.toml", PROJECT);
    await put("projects/dash/tickets/DASH-1.md", ticketText("DASH-1"));
    await put("projects/dash/tickets/DASH-2.md", ticketText("DASH-2"));
    await put("projects/dash/schedules/weekly-deps.md", SCHEDULE);
    await put("projects/ops/project.toml", PROJECT.replace("DASH", "OPS"));
    await put(
      "projects/ops/workflow.toml",
      '[[states]]\nid = "todo"\nname = "To do"\ncategory = "todo"\n\n' +
        '[[states]]\nid = "done"\nname = "Done"\ncategory = "done"\n\n' +
        '[[transitions]]\nfrom = "todo"\nto = "done"\nactor = ["human"]\n',
    );
    const s = await open();

    expect(s.problems()).toEqual([]);
    expect(s.projects().map((p) => p.slug)).toEqual(["dash", "ops"]);
    expect(s.project("dash")?.workflow.states.length).toBeGreaterThan(2);
    expect(s.project("ops")?.workflow.states.map((x) => x.id)).toEqual(["todo", "done"]);
    expect(s.tickets("dash").map((t) => t.key)).toEqual(["DASH-1", "DASH-2"]);
    expect(s.ticket("dash", "DASH-2")?.title).toBe("Do DASH-2");
    expect(s.schedules("dash").map((x) => x.id)).toEqual(["weekly-deps"]);
    expect(s.tickets("ops")).toEqual([]);
  });

  test("reports files it can't use and loads the rest", async () => {
    await put("projects/dash/project.toml", PROJECT);
    await put("projects/dash/tickets/DASH-1.md", ticketText("DASH-1"));
    await put("projects/dash/tickets/DASH-2.md", "no front matter");
    await put("projects/dash/tickets/DASH-3.md", ticketText("DASH-4"));
    await put("projects/dash/tickets/OPS-1.md", ticketText("OPS-1"));
    await put("projects/dash/tickets/notes.txt", "ignored");
    await put("projects/dash/schedules/other.md", SCHEDULE);
    await put("projects/nosettings/tickets/X-1.md", ticketText("X-1"));
    await put("projects/badtoml/project.toml", "name = ");
    await put("projects/twin/project.toml", PROJECT.replace("Dashboard", "Twin"));
    await put("projects/badflow/project.toml", PROJECT.replace("DASH", "FLOW"));
    await put("projects/badflow/workflow.toml", "states = []\n");
    await put("projects/Bad Name/project.toml", PROJECT);
    const s = await open();

    expect(s.projects().map((p) => p.slug)).toEqual(["dash"]);
    expect(s.tickets("dash").map((t) => t.key)).toEqual(["DASH-1"]);
    expect(s.schedules("dash")).toEqual([]);
    const paths = s.problems().map((p) => p.path);
    for (const path of [
      "projects/dash/tickets/DASH-2.md",
      "projects/dash/tickets/DASH-3.md",
      "projects/dash/tickets/OPS-1.md",
      "projects/dash/schedules/other.md",
      "projects/nosettings/project.toml",
      "projects/badtoml/project.toml",
      "projects/twin/project.toml",
      "projects/badflow/workflow.toml",
      "projects/Bad Name",
    ]) {
      expect(paths).toContain(path);
    }
    expect(paths).not.toContain("projects/dash/tickets/notes.txt");
    const twin = s.problems().find((p) => p.path === "projects/twin/project.toml");
    expect(twin?.message).toContain("already used by project dash");
    // An invalid file is kept as it is (§5.6).
    expect(await readFile(join(dir, "projects/dash/tickets/DASH-2.md"), "utf8")).toBe(
      "no front matter",
    );
  });
});

describe("Store: the global workflow", () => {
  const GLOBAL = "/home/someone/.config/herdr-board/workflow.toml";

  async function openWith(globalWorkflow: string): Promise<Store> {
    await store?.close();
    store = await Store.open({ dataDir: dir, globalWorkflow, globalWorkflowPath: GLOBAL });
    return store;
  }

  test.each([
    ["invalid TOML", "states = [\n"],
    ["an invalid section", "states = []\n"],
  ])("%s is reported once, against the global file", async (_, text) => {
    await put("projects/dash/project.toml", PROJECT);
    await put("projects/ops/project.toml", PROJECT.replace("DASH", "OPS"));
    const s = await openWith(text);

    expect(s.projects()).toEqual([]);
    const global = s.problems().filter((p) => p.path === GLOBAL);
    expect(global.length).toBeGreaterThan(0);
    expect(new Set(global.map((p) => JSON.stringify(p))).size).toBe(global.length);
    // Each project says why it wasn't loaded, without blaming its own files.
    for (const slug of ["dash", "ops"]) {
      const own = s.problems().filter((p) => p.path.startsWith(`projects/${slug}`));
      expect(own).toEqual([
        {
          path: `projects/${slug}`,
          message: `the global workflow (${GLOBAL}) has problems; the project is not loaded`,
        },
      ]);
    }
  });

  test("defaults to the usual path when none is given", async () => {
    await put("projects/dash/project.toml", PROJECT);
    store = await Store.open({ dataDir: dir, globalWorkflow: "states = [\n" });
    expect(store.problems().map((p) => p.path)).toContain(GLOBAL_WORKFLOW_FILE);
  });

  test("under pr (the default), a done state can't integrate; under merge it can (§6.4)", async () => {
    // done integrates, and nothing waits in a merging state.
    const integratingDone = [
      "[[states]]",
      'id = "todo"',
      'name = "To do"',
      'category = "todo"',
      "[[states]]",
      'id = "done"',
      'name = "Done"',
      'category = "done"',
      'on_enter = [{ effect = "integrate" }]',
      "[[transitions]]",
      'from = "todo"',
      'to = "done"',
      'actor = ["human"]',
      "",
    ].join("\n");
    await put("projects/dash/project.toml", PROJECT);
    await put("projects/dash/workflow.toml", integratingDone);
    await put(
      "projects/ops/project.toml",
      `${PROJECT.replace("DASH", "OPS")}[integrate]\nmode = "merge"\n`,
    );
    await put("projects/ops/workflow.toml", integratingDone);
    const s = await open();
    expect(s.projects().map((p) => p.slug)).toEqual(["ops"]);
    const problem = s.problems().find((p) => p.path === "projects/dash/workflow.toml");
    expect(problem?.message).toContain(
      'done is a done state with the integrate effect, but the project is in [integrate] mode = "pr"',
    );
  });

  test("a valid global workflow loads the projects", async () => {
    await put("projects/dash/project.toml", PROJECT);
    const s = await openWith("");
    expect(s.projects().map((p) => p.slug)).toEqual(["dash"]);
    expect(s.problems()).toEqual([]);
  });
});

describe("Store: writing tickets", () => {
  const base: Ticket = {
    key: "DASH-1",
    type: "task",
    title: "First",
    status: "backlog",
    created: "2026-11-30T10:00:00Z",
    updated: "2026-11-30T10:00:00Z",
    body: "## Description\n\nNew.\n",
  };

  test("records each written ticket in the change log", async () => {
    await put("projects/dash/project.toml", PROJECT);
    const s = await open();
    const start = s.changes.cursor();
    await s.writeTicket("dash", base, "human");
    await s.writeTicket("dash", { ...base, title: "Renamed" }, "human");
    const { changes } = s.changes.since(start);
    expect(changes.map(({ seq: _seq, at: _at, ...subject }) => subject)).toEqual([
      { kind: "ticket", project: "dash", key: "DASH-1" },
      { kind: "ticket", project: "dash", key: "DASH-1" },
    ]);
  });

  test("creates a ticket with the next key and reads it back after a restart", async () => {
    await put("projects/dash/project.toml", PROJECT);
    const s = await open();
    const key = await s.nextKey("dash", "human");
    expect(key).toBe("DASH-1");
    await s.writeTicket("dash", { ...base, key }, "human");
    expect(s.ticket("dash", key)?.title).toBe("First");

    const reopened = await open();
    expect(reopened.tickets("dash")).toEqual([{ ...base, key }]);
    expect(reopened.problems()).toEqual([]);
  });

  test("keeps the comments of a file it changes", async () => {
    await put("projects/dash/project.toml", PROJECT);
    await put("projects/dash/tickets/DASH-1.md", ticketText("DASH-1"));
    const s = await open();
    const ticket = s.ticket("dash", "DASH-1");
    if (!ticket) throw new Error("not loaded");
    await s.writeTicket("dash", { ...ticket, title: "Renamed" }, "human");
    const text = await readFile(join(dir, "projects/dash/tickets/DASH-1.md"), "utf8");
    expect(text).toContain("# a comment to keep");
    expect(text).toContain("title: Renamed");
  });

  test("refuses keys of another project and unknown projects", async () => {
    await put("projects/dash/project.toml", PROJECT);
    const s = await open();
    await expect(s.writeTicket("dash", { ...base, key: "OPS-1" }, "human")).rejects.toThrow(
      "doesn't belong to project dash",
    );
    await expect(s.nextKey("nope", "human")).rejects.toBeInstanceOf(UnknownProjectError);
  });

  test("a closed store refuses writes", async () => {
    await put("projects/dash/project.toml", PROJECT);
    const s = await open();
    await s.close();
    await expect(s.nextKey("dash", "human")).rejects.toThrow("closed");
    await expect(s.writeTicket("dash", base, "human")).rejects.toThrow("closed");
  });

  test("a ticket written with a higher key raises the counter", async () => {
    await put("projects/dash/project.toml", PROJECT);
    const s = await open();
    await s.writeTicket("dash", { ...base, key: "DASH-9" }, "human");
    expect(await s.nextKey("dash", "human")).toBe("DASH-10");
  });
});

describe("Store: the key counter never reuses a key", () => {
  test("not after the ticket file is deleted and the engine restarts", async () => {
    await put("projects/dash/project.toml", PROJECT);
    const s = await open();
    for (const _ of [1, 2, 3]) {
      const key = await s.nextKey("dash", "human");
      await s.writeTicket("dash", ticketWithKey(key), "human");
    }
    expect(await readFile(join(dir, "projects/dash/key-counter"), "utf8")).toBe("3\n");
    await rm(join(dir, "projects/dash/tickets/DASH-3.md"));
    const reopened = await open();
    expect(await reopened.nextKey("dash", "human")).toBe("DASH-4");
  });

  test("not when the counter is missing, behind or broken: keys in use count", async () => {
    await put("projects/dash/project.toml", PROJECT);
    await put("projects/dash/tickets/DASH-5.md", ticketText("DASH-5"));
    await mkdir(join(dir, "projects/dash/reviews/DASH-7"), { recursive: true });
    expect(await (await open()).nextKey("dash", "human")).toBe("DASH-8");

    await put("projects/dash/key-counter", "2\n");
    expect(await (await open()).nextKey("dash", "human")).toBe("DASH-8");

    await put("projects/dash/key-counter", "lots");
    const s = await open();
    expect(s.problems()).toEqual([
      {
        path: "projects/dash/key-counter",
        message: "the key counter must be a whole number; using the highest key in use",
      },
    ]);
    expect(await s.nextKey("dash", "human")).toBe("DASH-8");
  });

  test("not for keys assigned at the same time", async () => {
    await put("projects/dash/project.toml", PROJECT);
    await put("projects/dash/key-counter", "40\n");
    const s = await open();
    const keys = await Promise.all(Array.from({ length: 20 }, () => s.nextKey("dash", "human")));
    expect(new Set(keys).size).toBe(20);
    expect(keys.toSorted()).toEqual(
      Array.from({ length: 20 }, (_, i) => `DASH-${41 + i}`).toSorted(),
    );
    expect(await readFile(join(dir, "projects/dash/key-counter"), "utf8")).toBe("60\n");
  });
});

function ticketWithKey(key: string): Ticket {
  return {
    key,
    type: "task",
    title: `Ticket ${key}`,
    status: "backlog",
    created: "2026-11-30T10:00:00Z",
    updated: "2026-11-30T10:00:00Z",
    body: "",
  };
}
