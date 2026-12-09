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

/** One change of a ticket's state (§3.1 Ticket dialog, History). */
export interface StatusChange {
  /**
   * When. Exact (`exact`) for the state the ticket was created in (its
   * `created`), when its first version is unchanged since (`updated` equals
   * `created`), and for a change into its current state that the engine made
   * (its record in `runtime/entered.json`, §11). Otherwise the `updated` time
   * of the first version in the new state: commits are batched (§5.6), so a
   * later edit in the same batch moves it on, and the change happened at or
   * before it.
   */
  at: string;
  exact: boolean;
  /** The state before; `null` for the state the ticket was created in. */
  from: string | null;
  to: string;
  /**
   * Who changed the ticket in that commit (§5.6), in the order the commit
   * message lists them; for a change not committed yet, who has changed it
   * since. Empty when nobody is known.
   */
  by: string[];
}

/**
 * A ticket's state changes, newest first, from the committed versions of its
 * file (§5.6), plus its current state when that isn't committed yet
 * (`current`, by `pending`). `entered` is when the engine moved the ticket
 * into its current state, if it did (§11); it times that change exactly.
 * Commits are batched, so changes within one batch
 * show as one, with every author of the batch; a version that can't be
 * parsed is skipped. A folder that isn't a git repository, or a git that
 * can't run, gives only the current state.
 */
export async function statusHistory(
  folder: DataFolder,
  slug: string,
  current: Pick<Ticket, "key" | "status" | "created" | "updated">,
  pending: readonly string[],
  entered?: string,
): Promise<StatusChange[]> {
  const path = `${PROJECTS_DIR}/${slug}/${TICKETS_DIR}/${current.key}.md`;
  const log = await git(folder.root, [
    "log",
    "--format=%x01%H%n%B%x02",
    "--no-renames",
    "--",
    path,
  ]);
  /** Oldest first. */
  const commits: { hash: string; by: string[] }[] = [];
  if (log !== undefined) {
    for (const entry of new TextDecoder().decode(log).split("\u0002")) {
      const start = entry.indexOf("\u0001");
      if (start < 0) continue;
      const [hash = "", ...message] = entry.slice(start + 1).split("\n");
      commits.unshift({ hash, by: authorsIn(message, current.key) });
    }
  }
  const versions =
    commits.length === 0
      ? []
      : ((await catFiles(
          folder.root,
          commits.map((c) => `${c.hash}:${path}`),
        )) ?? []);

  const changes: StatusChange[] = [];
  let state: string | null = null;
  const step = (version: Pick<Ticket, "status" | "created" | "updated">, by: string[]) => {
    if (version.status === state) return;
    // The first version names the state the ticket was created in only if
    // nothing changed since: a ticket created and moved within one batch
    // (§5.6) shows only its later state, entered at or before `updated`.
    const untouched = state === null && version.created === version.updated;
    changes.push({
      at: untouched ? version.created : version.updated,
      exact: untouched,
      from: state,
      to: version.status,
      by,
    });
    state = version.status;
  };
  for (const [i, commit] of commits.entries()) {
    const text = versions[i];
    const parsed = text === undefined ? undefined : parseTicket(text);
    if (parsed?.ok) step(parsed.value, commit.by);
  }
  step(current, [...pending]);
  const last = changes.at(-1);
  if (last && entered !== undefined && timesLastChange(changes, entered)) {
    last.at = entered;
    last.exact = true;
  }
  return changes.reverse();
}

/**
 * Whether the engine's record of when the ticket entered its current state
 * is the time of the last change (oldest first): after the change before it,
 * and not after the version that has the new state. A record older than that
 * belongs to an earlier stay in the state.
 */
function timesLastChange(changes: readonly StatusChange[], entered: string): boolean {
  const last = changes.at(-1);
  if (last === undefined || last.from === null) return false;
  const at = Date.parse(entered);
  const before = changes.at(-2);
  return at <= Date.parse(last.at) && (before === undefined || at >= Date.parse(before.at));
}

/** The authors a commit message names for `key`: its line `KEY: human, agent:r-1` (§5.6). */
function authorsIn(message: readonly string[], key: string): string[] {
  const prefix = `${key}: `;
  const line = message.find((l) => l.startsWith(prefix));
  if (line === undefined) return [];
  return line
    .slice(prefix.length)
    .split(",")
    .map((a) => a.trim())
    .filter((a) => a !== "");
}
