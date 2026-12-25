import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { git } from "./git.ts";
import { isNotFound } from "./keys.ts";
import {
  DATA_FORMAT,
  DataFormatError,
  type DataFormatOptions,
  MIGRATIONS,
  type Migration,
  readDataFormat,
} from "./migrate.ts";
import { Store } from "./store.ts";
import { removeDir, tempDir } from "./test-support.test-helpers.ts";

const TICKET = `---
key: DASH-1
type: task
title: Do DASH-1
status: backlog
created: 2026-11-29T16:40:00Z
updated: 2026-11-29T16:40:00Z
---

Body.
`;

const PROJECT = 'name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "git@example.com:a/b.git"\n';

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

async function read(path: string): Promise<string | undefined> {
  try {
    return await readFile(join(dir, path), "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  return stat(join(dir, path)).then(
    () => true,
    () => false,
  );
}

async function open(dataFormat?: DataFormatOptions): Promise<Store> {
  await store?.close();
  store = undefined;
  store = await Store.open({ dataDir: dir, watch: false, dataFormat });
  return store;
}

/** Commit subjects, oldest first. */
async function subjects(): Promise<string[]> {
  const log = await git(dir, ["log", "--reverse", "--format=%s"]);
  return log.split("\n").filter((l) => l !== "");
}

async function head(): Promise<string> {
  return (await git(dir, ["rev-parse", "HEAD"])).trim();
}

/** A data folder an engine made before §4.6: a project, committed, without `data-format`. */
async function oldFolder(): Promise<void> {
  await put("projects/dash/project.toml", PROJECT);
  await git(dir, ["init", "--quiet", "--initial-branch=main"]);
  await put(".gitignore", "runtime/\n");
  await git(dir, ["add", "--all"]);
  await git(dir, [
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@example.com",
    "commit",
    "--quiet",
    "-m",
    "Old engine",
  ]);
}

/** Steps 1→2→…→`newest`, each appending its number to `steps.log`. */
function steps(newest: number, overrides: Partial<Record<number, Migration["run"]>> = {}) {
  const migrations: Migration[] = [];
  for (let from = 1; from < newest; from++) {
    migrations.push({
      from,
      name: `step ${from}`,
      run:
        overrides[from] ??
        (async ({ folder }) => {
          const log = (await read("steps.log")) ?? "";
          await writeFile(join(folder.root, "steps.log"), `${log}${from}\n`);
        }),
    });
  }
  return { migrations, newest };
}

describe("the engine's own data format", () => {
  test("the steps run 1, 2, … without gaps up to DATA_FORMAT", () => {
    expect(MIGRATIONS.map((m) => m.from)).toEqual(
      Array.from({ length: DATA_FORMAT - 1 }, (_, i) => i + 1),
    );
  });

  test("a new data folder gets the newest format, committed with the rest", async () => {
    const opened = await open();
    expect(await read("data-format")).toBe(`${DATA_FORMAT}\n`);
    expect(opened.migration).toEqual({
      from: DATA_FORMAT,
      to: DATA_FORMAT,
      kept: [],
      created: true,
    });
    await opened.commit();
    expect(await git(dir, ["ls-files", "data-format"])).toBe("data-format\n");
    expect(await subjects()).not.toContainEqual(expect.stringContaining("data format step"));
  });

  test("files put in a folder before any engine committed it are the newest format", async () => {
    await put("projects/dash/project.toml", PROJECT);
    const opened = await open();
    expect(opened.migration.created).toBe(true);
    expect(await read("data-format")).toBe(`${DATA_FORMAT}\n`);
  });

  test("a data folder made before §4.6 is format 1 and is migrated by the real steps", async () => {
    await oldFolder();
    const opened = await open();
    expect(opened.migration.from).toBe(1);
    expect(opened.migration.to).toBe(DATA_FORMAT);
    expect(await read("data-format")).toBe(`${DATA_FORMAT}\n`);
    expect(await subjects()).toEqual([
      "Old engine",
      // The engine's .gitignore lines, added before migrating.
      "Update .gitignore",
      "Before data format step 1 to 2: record the data format",
      "Data format step 1 to 2: record the data format",
      "Before data format step 2 to 3: mark tickets imported from GitHub",
      "Data format step 2 to 3: mark tickets imported from GitHub",
    ]);
    expect(opened.projects().map((p) => p.slug)).toEqual(["dash"]);
    // Opened again, nothing more to do.
    const again = await open();
    expect(again.migration).toEqual({ from: DATA_FORMAT, to: DATA_FORMAT, kept: [] });
    expect((await subjects()).length).toBe(6);
  });
});

describe("migrations", () => {
  test("an older data folder is migrated in order, with a commit before each step", async () => {
    await oldFolder();
    const seen: { from: number; format: number | undefined; status: string }[] = [];
    const record = (from: number): Migration["run"] => {
      return async ({ folder }) => {
        seen.push({
          from,
          format: await readDataFormat(folder),
          status: await git(dir, ["status", "--porcelain"]),
        });
        const log = (await read("steps.log")) ?? "";
        await writeFile(join(folder.root, "steps.log"), `${log}${from}\n`);
      };
    };
    const opened = await open(steps(4, { 1: record(1), 2: record(2), 3: record(3) }));

    expect(seen).toEqual([
      { from: 1, format: undefined, status: "" },
      { from: 2, format: 2, status: "" },
      { from: 3, format: 3, status: "" },
    ]);
    expect(await read("steps.log")).toBe("1\n2\n3\n");
    expect(await read("data-format")).toBe("4\n");
    expect(await subjects()).toEqual([
      "Old engine",
      "Update .gitignore",
      "Before data format step 1 to 2: step 1",
      "Data format step 1 to 2: step 1",
      "Before data format step 2 to 3: step 2",
      "Data format step 2 to 3: step 2",
      "Before data format step 3 to 4: step 3",
      "Data format step 3 to 4: step 3",
    ]);
    const before = (await git(dir, ["rev-list", "--reverse", "HEAD"])).split("\n")[2] ?? "";
    expect(opened.migration).toEqual({ from: 1, to: 4, before, kept: [] });
    // It only marks the point: what was pending was committed before it.
    expect(await git(dir, ["show", "--name-only", "--format=", before])).toBe("");
    expect(await git(dir, ["log", "-1", "--format=%B", `${before}~1`])).toBe(
      "Update .gitignore\n\n.gitignore: system\n\n",
    );
    // The commit before a step has only its subject; a step's lists what it changed.
    expect(await git(dir, ["log", "-1", "--format=%B", before])).toBe(
      "Before data format step 1 to 2: step 1\n\n",
    );
    expect(await git(dir, ["status", "--porcelain"])).toBe("");
  });

  test("a step's commit lists the files and tickets it changed as system (§5.6)", async () => {
    await oldFolder();
    await put("projects/dash/tickets/DASH-1.md", TICKET);
    await open(steps(1));
    await store?.close();
    store = undefined;
    await open(
      steps(2, {
        1: async ({ folder }) => {
          const ticket = join(folder.root, "projects/dash/tickets/DASH-1.md");
          await writeFile(ticket, (await readFile(ticket, "utf8")).replace("Do DASH-1", "Do it"));
          await writeFile(join(folder.root, "notes.txt"), "new\n");
        },
      }),
    );
    expect(await git(dir, ["log", "-1", "--format=%B"])).toBe(
      "Data format step 1 to 2: step 1\n\nDASH-1: system\ndata-format: system\nnotes.txt: system\n\n",
    );
    // The commit before it is empty: nothing was pending.
    expect(await git(dir, ["log", "-1", "--format=%B", "HEAD~1"])).toBe(
      "Before data format step 1 to 2: step 1\n\n",
    );
  });

  test("a hand edit made while the engine was stopped is committed as manual before the steps", async () => {
    await oldFolder();
    // An engine of format 1 ran on it, and stopped.
    await open(steps(1));
    await store?.close();
    store = undefined;
    // Edited by hand while no engine ran.
    await put("projects/dash/tickets/DASH-1.md", TICKET);
    await put("projects/dash/project.toml", PROJECT.replace("Dashboard", "Board"));

    const opened = await open(steps(2));
    const commits = await subjects();
    expect(commits.slice(-3)).toEqual([
      "Update DASH-1",
      "Before data format step 1 to 2: step 1",
      "Data format step 1 to 2: step 1",
    ]);
    expect(await git(dir, ["log", "-1", "--format=%B", `${opened.migration.before}~1`])).toBe(
      "Update DASH-1\n\nDASH-1: manual\nprojects/dash/project.toml: manual\n\n",
    );
    expect(
      await git(dir, ["show", "--name-only", "--format=", opened.migration.before ?? ""]),
    ).toBe("");
    // The edits are read as usual.
    expect(opened.projects().map((p) => p.name)).toEqual(["Board"]);
    expect(opened.ticket("dash", "DASH-1")?.title).toBe("Do DASH-1");
  });

  test("a data folder at a middle format runs only the steps after it", async () => {
    await oldFolder();
    await put("data-format", "3\n");
    const opened = await open(steps(5));
    expect(await read("steps.log")).toBe("3\n4\n");
    expect(opened.migration.from).toBe(3);
    expect(opened.migration.to).toBe(5);
  });

  test("a step keeps a copy of the runtime/ files it changes", async () => {
    await oldFolder();
    await put("runtime/runs.jsonl", "old\n");
    const opened = await open(
      steps(2, {
        1: async ({ folder, keepRuntimeFile }) => {
          await keepRuntimeFile("runs.jsonl");
          await keepRuntimeFile("missing.json");
          await writeFile(folder.runs, "new\n");
          // A second call keeps the copy from before the step.
          await keepRuntimeFile("runs.jsonl");
        },
      }),
    );
    expect(await read("runtime/runs.jsonl")).toBe("new\n");
    expect(await read("runtime/runs.jsonl.before-format-1")).toBe("old\n");
    expect(opened.migration.kept).toEqual(["runtime/runs.jsonl.before-format-1"]);
  });

  test("a failing step leaves the data folder at the last commit and the engine doesn't start", async () => {
    await oldFolder();
    await put("runtime/runs.jsonl", "old\n");
    await put("runtime/inbox.json", "{}\n");
    // An ignored file there before the step stays.
    await put("projects/dash/.project.toml.swp", "mine");
    const failing = steps(4, {
      2: async ({ folder, keepRuntimeFile }) => {
        await writeFile(join(folder.root, "projects/dash/project.toml"), "broken");
        await writeFile(join(folder.root, "projects/dash/created.txt"), "new");
        // Created files that .gitignore ignores are removed too.
        await writeFile(join(folder.root, "projects/dash/.created.md.swp"), "new");
        await keepRuntimeFile("runs.jsonl");
        await writeFile(folder.runs, "half migrated\n");
        await writeFile(join(folder.runtime, "created.json"), "{}");
        // Directories it made are removed with what's in them.
        await mkdir(join(folder.root, "projects/dash/made/deeper"), { recursive: true });
        await writeFile(join(folder.root, "projects/dash/made/deeper/x.txt"), "new");
        await mkdir(join(folder.root, "projects/dash/empty"));
        await mkdir(join(folder.runtime, "made"));
        await writeFile(join(folder.runtime, "made/y.json"), "{}");
        await writeFile(folder.dataFormat, "3\n");
        throw new Error("disk on fire");
      },
    });

    const error = await open(failing).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DataFormatError);
    const message = (error as Error).message;
    expect(message).toContain("data format step 2 to 3 (step 2) failed: disk on fire");

    // Step 1 stays; the folder is at the commit made before step 2.
    const commit = await head();
    expect(message).toContain(commit);
    expect(await subjects()).toEqual([
      "Old engine",
      "Update .gitignore",
      "Before data format step 1 to 2: step 1",
      "Data format step 1 to 2: step 1",
      "Before data format step 2 to 3: step 2",
    ]);
    expect(await read("data-format")).toBe("2\n");
    expect(await read("steps.log")).toBe("1\n");
    expect(await read("projects/dash/project.toml")).toBe(PROJECT);
    expect(await read("projects/dash/created.txt")).toBeUndefined();
    expect(await read("projects/dash/.created.md.swp")).toBeUndefined();
    expect(await read("projects/dash/.project.toml.swp")).toBe("mine");
    expect(await read("runtime/runs.jsonl")).toBe("old\n");
    expect(await read("runtime/runs.jsonl.before-format-2")).toBeUndefined();
    expect(await read("runtime/created.json")).toBeUndefined();
    expect(await read("runtime/inbox.json")).toBe("{}\n");
    expect(await exists("projects/dash/made")).toBe(false);
    expect(await exists("projects/dash/empty")).toBe(false);
    expect(await exists("runtime/made")).toBe(false);
    expect(await exists("projects/dash")).toBe(true);
    expect(await git(dir, ["status", "--porcelain"])).toBe("");

    // The lock was released: an engine whose step works picks up from format 2.
    const opened = await open(steps(4));
    expect(opened.migration.from).toBe(2);
    expect(await read("steps.log")).toBe("1\n2\n3\n");
  });

  test("a data-format deleted from a migrated data folder is refused, not migrated again", async () => {
    await oldFolder();
    await open(steps(3));
    await store?.close();
    store = undefined;
    const migrated = await head();
    await rm(join(dir, "data-format"));

    let ran = false;
    const error = await open(
      steps(3, {
        1: async () => {
          ran = true;
        },
      }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DataFormatError);
    expect((error as Error).message).toContain("has no data-format, but its history has one");
    expect(ran).toBe(false);
    expect(await head()).toBe(migrated);

    // Put back, the engine starts with nothing to do.
    await git(dir, ["checkout", "--", "data-format"]);
    const opened = await open(steps(3));
    expect(opened.migration).toEqual({ from: 3, to: 3, kept: [] });
  });

  test("a missing step is refused", async () => {
    await oldFolder();
    const error = await open({ migrations: [], newest: 2 }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DataFormatError);
    expect((error as Error).message).toContain("no migration from data format 1 to 2");
  });
});

describe("a newer data folder", () => {
  test("is refused, naming both formats and the commit before the migration", async () => {
    await oldFolder();
    // A newer engine migrated it from 2 to 4.
    await open(steps(4));
    const before = (await git(dir, ["rev-list", "--reverse", "HEAD"])).split("\n")[4];
    await store?.close();
    store = undefined;
    const commits = await subjects();

    const error = await open(steps(2)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DataFormatError);
    const message = (error as Error).message;
    expect(message).toContain("is at data format 4");
    expect(message).toContain("understands data formats up to 2");
    expect(message).toContain("Run a newer engine");
    expect(message).toContain(
      `restore the data folder to the commit before the migration, ${before}`,
    );
    expect(await git(dir, ["log", "-1", "--format=%s", before ?? ""])).toBe(
      "Before data format step 2 to 3: step 2\n",
    );
    // Nothing changed, and nothing downgraded.
    expect(await subjects()).toEqual(commits);
    expect(await read("data-format")).toBe("4\n");

    // Restoring that commit, as the message says, lets the older engine start.
    await git(dir, ["reset", "--quiet", "--hard", before ?? ""]);
    expect((await open(steps(2))).migration).toEqual({ from: 2, to: 2, kept: [] });
  });

  test("without that commit in its history, says to restore one from before the migration", async () => {
    await oldFolder();
    await put("data-format", "9\n");
    const error = await open(steps(3)).catch((e: unknown) => e);
    expect((error as Error).message).toContain(
      "restore the data folder to a commit made before its migration to data format 4",
    );
  });

  test("an invalid data-format is refused", async () => {
    await oldFolder();
    await put("data-format", "two\n");
    const error = await open().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DataFormatError);
    expect((error as Error).message).toContain("not a data format");
  });
});
