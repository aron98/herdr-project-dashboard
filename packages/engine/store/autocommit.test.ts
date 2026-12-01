/** The store's git history and hand edits (§5.6), with a temporary git repository. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseTicket, type Ticket } from "@herdr-board/core";
import { git } from "./git.ts";
import { InvalidFileError, Store, type StoreOptions } from "./store.ts";
import { removeDir, tempDir } from "./test-support.test-helpers.ts";

const PROJECT = 'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n';

function ticketText(key: string, title = `Do ${key}`): string {
  return `---
key: ${key}
type: task
title: ${title}
status: backlog
created: 2026-11-29T16:40:00Z
updated: 2026-11-29T16:40:00Z
---

Body of ${key}.
`;
}

let dir: string;
let store: Store | undefined;
beforeEach(async () => {
  dir = await tempDir();
  await put("projects/dash/project.toml", PROJECT);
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

async function open(options: Partial<StoreOptions> = {}): Promise<Store> {
  await store?.close();
  store = await Store.open({ dataDir: dir, commitInterval: 60_000, watchDebounce: 20, ...options });
  return store;
}

/** Commit messages, newest first. */
async function messages(): Promise<string[]> {
  const out = await git(dir, ["log", "--format=%B%x00"]).catch(() => "");
  return out
    .split("\0")
    .map((m) => m.trim())
    .filter((m) => m !== "");
}

async function waitFor(check: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const until = Date.now() + 5_000;
  while (!(await check())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(20);
  }
}

/** Gives the watcher time to see (and ignore) the engine's own writes. */
const settle = () => Bun.sleep(200);

const ticketPath = (key: string) => `projects/dash/tickets/${key}.md`;

/** A ticket parsed from {@link ticketText}. */
function fixture(key: string): Ticket {
  const parsed = parseTicket(ticketText(key));
  if (!parsed.ok) throw new Error("bad fixture");
  return parsed.value;
}

function ticket(s: Store, key: string): Ticket {
  const t = s.ticket("dash", key);
  if (!t) throw new Error(`no ticket ${key}`);
  return t;
}

describe("auto-commit", () => {
  test("a new data folder becomes a repository; what was there is committed", async () => {
    await open();
    await store?.commit();
    const [first] = await messages();
    expect(first).toContain(".gitignore: system");
    expect(first).toContain("projects/dash/project.toml: manual");
    expect(await git(dir, ["status", "--porcelain"])).toBe("");
  });

  test("names the tickets that changed and who changed them", async () => {
    const s = await open();
    await s.commit();
    const key = await s.nextKey("dash", "human");
    const base = fixture(key);
    await s.writeTicket("dash", base, "human");
    await s.writeTicket("dash", { ...base, title: "Agent's title" }, "agent:r-12");
    await s.writeTicket("dash", { ...base, key: "DASH-2", title: "Planned" }, "system");
    await settle();
    await s.commit();
    expect((await messages())[0]).toBe(
      "Update DASH-1, DASH-2\n\nDASH-1: human, agent:r-12\nDASH-2: system",
    );
  });

  test("commits at most once per interval", async () => {
    const s = await open({ commitInterval: 300 });
    await s.commit();
    const before = (await messages()).length;
    const key = await s.nextKey("dash", "human");
    await s.writeTicket("dash", fixture(key), "human");
    await Bun.sleep(100);
    expect(await messages()).toHaveLength(before);
    await waitFor(async () => (await messages()).length === before + 1, "the batch commit");
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: human");
  });

  test("commits pending changes when the store closes", async () => {
    const s = await open();
    await s.commit();
    const key = await s.nextKey("dash", "human");
    await s.writeTicket("dash", fixture(key), "human");
    await s.close();
    store = undefined;
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: human");
  });
});

describe("hand edits", () => {
  test("a changed ticket is reloaded and committed as manual", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open();
    await s.commit();
    await put(ticketPath("DASH-1"), ticketText("DASH-1", "Edited by hand"));
    await waitFor(() => ticket(s, "DASH-1").title === "Edited by hand", "the reload");
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: manual");
  });

  test("a hand edit after an engine write is listed with both authors", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open();
    await s.commit();
    await s.writeTicket("dash", { ...ticket(s, "DASH-1"), title: "By the engine" }, "human");
    await settle();
    await put(ticketPath("DASH-1"), ticketText("DASH-1", "Then by hand"));
    await waitFor(() => ticket(s, "DASH-1").title === "Then by hand", "the reload");
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: human, manual");
  });

  test("new and deleted ticket files are picked up", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open();
    await s.commit();
    await put(ticketPath("DASH-5"), ticketText("DASH-5"));
    await rm(join(dir, ticketPath("DASH-1")));
    await waitFor(
      () => s.ticket("dash", "DASH-5") !== undefined && s.ticket("dash", "DASH-1") === undefined,
      "the reload",
    );
    // The counter never hands out a key that appeared by hand.
    expect(await s.nextKey("dash", "human")).toBe("DASH-6");
    await settle();
    await s.commit();
    expect((await messages())[0]).toBe(
      "Update DASH-1, DASH-5, DASH-6\n\nDASH-1: manual\nDASH-5: manual\nDASH-6: human",
    );
  });

  test("an invalid file is kept as it is, reported and committed", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open();
    await s.commit();
    const broken = ticketText("DASH-1").replace("status: backlog\n", "");
    await put(ticketPath("DASH-1"), broken);
    await waitFor(() => s.problemsWith(ticketPath("DASH-1")).length > 0, "the problem");

    // The last valid version is still shown, with the problem as its error badge.
    expect(ticket(s, "DASH-1").title).toBe("Do DASH-1");
    expect(s.problems().map((p) => p.path)).toEqual([ticketPath("DASH-1")]);
    // The engine doesn't overwrite it.
    await expect(s.writeTicket("dash", ticket(s, "DASH-1"), "human")).rejects.toBeInstanceOf(
      InvalidFileError,
    );
    expect(await readFile(join(dir, ticketPath("DASH-1")), "utf8")).toBe(broken);
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: manual");

    // Fixed by hand: the problem goes and the ticket is reloaded.
    await put(ticketPath("DASH-1"), ticketText("DASH-1", "Fixed"));
    await waitFor(() => ticket(s, "DASH-1").title === "Fixed", "the fix");
    expect(s.problems()).toEqual([]);
  });

  test("an invalid new ticket file is reported and not loaded", async () => {
    const s = await open();
    await put(ticketPath("DASH-3"), "not a ticket");
    await waitFor(() => s.problemsWith(ticketPath("DASH-3")).length > 0, "the problem");
    expect(s.ticket("dash", "DASH-3")).toBeUndefined();
  });

  test("project settings are reloaded; invalid ones keep the loaded project", async () => {
    const s = await open();
    await put("projects/dash/project.toml", PROJECT.replace("Dashboard", "Renamed"));
    await waitFor(() => s.project("dash")?.name === "Renamed", "the reload");

    await put("projects/dash/project.toml", 'name = "Broken"\n');
    await waitFor(() => s.problemsWith("projects/dash/project.toml").length > 0, "the problem");
    expect(s.project("dash")?.name).toBe("Renamed");

    await put("projects/dash/project.toml", PROJECT);
    await waitFor(() => s.project("dash")?.name === "Dashboard", "the fix");
    expect(s.problems()).toEqual([]);
  });

  test("a project added by hand is loaded", async () => {
    const s = await open();
    await put("projects/ops/project.toml", PROJECT.replace("DASH", "OPS"));
    await waitFor(() => s.project("ops") !== undefined, "the new project");
  });

  test("edits made while the engine was stopped are committed as manual", async () => {
    await open();
    await store?.close();
    store = undefined;
    await put(ticketPath("DASH-2"), ticketText("DASH-2"));
    const s = await open();
    expect(s.ticket("dash", "DASH-2")).toBeDefined();
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-2\n\nDASH-2: manual");
  });

  test("without the watcher, a hand edit is still committed as manual and reloaded", async () => {
    await put(ticketPath("DASH-1"), ticketText("DASH-1"));
    const s = await open({ watch: false });
    await s.commit();
    await put(ticketPath("DASH-1"), ticketText("DASH-1", "Unwatched"));
    await s.commit();
    expect((await messages())[0]).toBe("Update DASH-1\n\nDASH-1: manual");
    expect(ticket(s, "DASH-1").title).toBe("Unwatched");
  });
});
