/**
 * When each ticket entered its current state, from the data folder's git
 * history (§5.6, §11). The inbox uses it to tell whether a notice still holds
 * and how old an item is; without it, the ticket's `updated` time stands in.
 *
 * For a ticket whose committed state is its current one, the engine walks the
 * committed versions of its file from the newest back, while they are in that
 * state. The oldest of them is the one that entered it, and its `updated` time
 * says when: the engine sets `updated` on every change, while the commit
 * comes later (commits are batched, §5.6), after a notice raised for the
 * change. A ticket whose state changed since its last commit, a folder that
 * isn't a git repository, or a git that can't run gives no time.
 */
import { join } from "node:path";
import { parseTicket, type Ticket } from "@herdr-board/core";
import type { DataFolder } from "./layout.ts";
import { PROJECTS_DIR, TICKETS_DIR } from "./layout.ts";

/** The time each ticket entered its current state, by key; tickets without one are left out. */
export async function enteredTimes(
  folder: DataFolder,
  slug: string,
  tickets: Iterable<Pick<Ticket, "key" | "status">>,
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const dir = `${PROJECTS_DIR}/${slug}/${TICKETS_DIR}`;
  const log = await git(folder.root, [
    "log",
    "--format=%x01%H",
    "--name-only",
    "--no-renames",
    "--",
    dir,
  ]);
  if (log === undefined) return result;

  // Each file's commits, newest first.
  const commits = new Map<string, string[]>();
  let commit = "";
  for (const line of new TextDecoder().decode(log).split("\n")) {
    if (line.startsWith("\u0001")) commit = line.slice(1);
    else if (line !== "" && commit !== "") {
      const list = commits.get(line) ?? [];
      list.push(commit);
      commits.set(line, list);
    }
  }

  interface Walk {
    key: string;
    status: string;
    path: string;
    commits: string[];
    next: number;
    entered?: string;
  }
  let walking: Walk[] = [];
  for (const t of tickets) {
    const path = `${dir}/${t.key}.md`;
    const list = commits.get(path);
    if (list) walking.push({ key: t.key, status: t.status, path, commits: list, next: 0 });
  }
  // One `git cat-file --batch` per round, each round one version further back.
  while (walking.length > 0) {
    const versions = await catFiles(
      folder.root,
      walking.map((w) => `${w.commits[w.next]}:${w.path}`),
    );
    if (versions === undefined) break;
    const still: Walk[] = [];
    for (const [i, w] of walking.entries()) {
      const text = versions[i];
      const parsed = text === undefined ? undefined : parseTicket(text);
      if (parsed?.ok && parsed.value.status === w.status) {
        w.entered = parsed.value.updated;
        w.next++;
        if (w.next < w.commits.length) {
          still.push(w);
          continue;
        }
      }
      if (w.entered !== undefined) result.set(w.key, w.entered);
    }
    walking = still;
  }
  return result;
}

/** Runs git in `cwd`; its output, or `undefined` if it fails. */
async function git(cwd: string, args: string[], input?: string): Promise<Uint8Array | undefined> {
  try {
    const child = Bun.spawn(["git", "-C", cwd, ...args], {
      stdin: input === undefined ? "ignore" : new Blob([input]),
      stdout: "pipe",
      stderr: "ignore",
      env: { ...process.env, GIT_DIR: join(cwd, ".git"), GIT_WORK_TREE: cwd, LC_ALL: "C" },
    });
    const [out, code] = await Promise.all([new Response(child.stdout).arrayBuffer(), child.exited]);
    return code === 0 ? new Uint8Array(out) : undefined;
  } catch {
    return undefined;
  }
}

/** The contents of `<commit>:<path>` objects, in order; `undefined` where one is missing. */
async function catFiles(
  cwd: string,
  objects: readonly string[],
): Promise<(string | undefined)[] | undefined> {
  const out = await git(cwd, ["cat-file", "--batch"], `${objects.join("\n")}\n`);
  if (out === undefined) return undefined;
  const decoder = new TextDecoder();
  const result: (string | undefined)[] = [];
  let at = 0;
  for (let i = 0; i < objects.length; i++) {
    const end = out.indexOf(10, at);
    if (end < 0) return undefined;
    const header = decoder.decode(out.subarray(at, end)).split(" ");
    at = end + 1;
    if (header.length !== 3 || header[1] === "missing") {
      result.push(undefined);
      continue;
    }
    const size = Number(header[2]);
    result.push(header[1] === "blob" ? decoder.decode(out.subarray(at, at + size)) : undefined);
    at += size + 1;
  }
  return result;
}
