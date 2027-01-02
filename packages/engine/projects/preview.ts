/**
 * What a project holds (§7.1), shown before it is deleted: its tickets and
 * open runs, its worktrees, the work in them and on the tickets' branches
 * that isn't in the base branch, its linked issues and open pull requests.
 */
import { createHash } from "node:crypto";
import {
  type ExternalRef,
  isRunInProgress,
  type Project,
  type RemovalPreview,
  type Run,
  type UnmergedWork,
} from "@herdr-board/core";
import { openChatRuns } from "../dispatch/chat.ts";
import { baseRef, clonePath, expandHome, nodeCommands, nodeHome } from "../dispatch/checkout.ts";
import { reachableNodes } from "../dispatch/reachable.ts";
import { nodeAliases } from "../dispatch/start.ts";
import type { Topology } from "../nodes/topology.ts";
import type { NodeRuntime } from "../runtime/types.ts";
import { keyNumber } from "../store/keys.ts";
import type { Store } from "../store/store.ts";
import { issueUrl } from "../sync/linked.ts";

export interface PreviewOptions {
  store: Store;
  runtime: NodeRuntime;
  topology: Topology;
  onError: (error: unknown) => void;
}

/** Seconds a fetch may take; without one the counts are of what the clone last saw. */
const FETCH_TIMEOUT = 30;

/**
 * Shell snippet: for each branch `board/$3-*` of the clone `$1`, its head and
 * how many of its commits aren't in the base `$2` (or the clone's own `$4`).
 * One whose changes are all in the base, as after a squash merge, has none.
 * `?` when it can't be told.
 */
const BRANCHES_SCRIPT = [
  'cd "$1" || exit',
  'b=$(git rev-parse --verify --quiet "$2^{commit}") || b=',
  'l=$(git rev-parse --verify --quiet "refs/heads/$4^{commit}") || l=',
  'git for-each-ref --format="%(refname:short) %(objectname)" "refs/heads/board/$3-*" |',
  "while read -r name head; do",
  '  n="?"',
  '  if [ -n "$b" ]; then',
  '    n=$(git rev-list --count "$head" --not "$b" $l) || n="?"',
  '    if [ "$n" != 0 ] && m=$(git merge-tree --write-tree "$b" "$head" 2>/dev/null) &&',
  '      [ "$m" = "$(git rev-parse "$b^{tree}")" ]; then n=0; fi',
  "  fi",
  '  printf "%s %s %s\\n" "$name" "$head" "$n"',
  "done",
].join("\n");

/**
 * Shell snippet: for each worktree given, how many changes aren't committed,
 * how many commits no branch or remote has, and its branch (`-` without one).
 */
const WORKTREES_SCRIPT = [
  "for w; do",
  '  [ -e "$w/.git" ] || continue',
  '  c=$(git -C "$w" status --porcelain 2>/dev/null | wc -l | tr -d " ")',
  '  n=$(git -C "$w" rev-list --count HEAD --not --branches --remotes 2>/dev/null) || n="?"',
  '  b=$(git -C "$w" symbolic-ref --quiet --short HEAD) || b=-',
  '  printf "%s %s %s %s\\n" "$c" "$n" "$b" "$w"',
  "done",
].join("\n");

interface NodeFindings {
  worktrees: string[];
  unmerged: UnmergedWork[];
}

export async function previewRemoval(
  options: PreviewOptions,
  project: Project,
): Promise<RemovalPreview> {
  const { store, runtime, topology, onError } = options;
  const { slug } = project;
  const tickets = store.tickets(slug);
  const categories = new Map(project.workflow.states.map((s) => [s.id, s.category]));
  const runs = store.runs().filter((r) => r.project === slug);

  const worktrees: RemovalPreview["worktrees"] = [];
  const unmerged: UnmergedWork[] = [];
  const unknown: string[] = [];
  // Only a run that got as far as its worktree left something on its node.
  const nodes = [...new Set(runs.filter((r) => r.worktree !== null).map((r) => r.node))].sort();
  const reachable = new Set(await reachableNodes(runtime, topology, nodes));
  await Promise.all(
    nodes.map(async (node) => {
      if (!reachable.has(node)) return void unknown.push(node);
      try {
        const found = await lookOn(
          options,
          project,
          node,
          runs.filter((r) => r.node === node),
        );
        worktrees.push(...found.worktrees.map((path) => ({ node, path })));
        unmerged.push(...found.unmerged);
      } catch (error) {
        onError(error);
        unknown.push(node);
      }
    }),
  );

  const preview = {
    project: slug,
    name: project.name,
    tickets: tickets.length,
    open_tickets: tickets.filter(
      (t) => !["done", "cancelled"].includes(categories.get(t.status) ?? ""),
    ).length,
    runs: runs
      .filter(isRunInProgress)
      .map((r) => ({ run: r.id, kind: r.kind, ticket: r.ticket, node: r.node })),
    chats: openChatRuns(store, slug).length,
    schedules: store.schedules(slug).length,
    worktrees: worktrees.sort((a, b) => compare(a.node, b.node) || compare(a.path, b.path)),
    unmerged: unmerged.sort(
      (a, b) =>
        compare(a.ticket ?? "", b.ticket ?? "") ||
        compare(a.node, b.node) ||
        compare(a.worktree ?? "", b.worktree ?? ""),
    ),
    issues: tickets.flatMap((t) => {
      const external = t.external as ExternalRef | null | undefined;
      if (external?.adapter !== "github" || external.number === undefined) return [];
      const { repo, number } = external;
      return [{ ticket: t.key, issue: `${repo}#${number}`, url: issueUrl(repo, number) }];
    }),
    pull_requests: store.prs.all().flatMap(({ project: p, ticket, record }) =>
      p === slug && record.state === "open" && record.number !== undefined
        ? [
            {
              ticket,
              number: record.number,
              url: record.url ?? `${record.repo}#${record.number}`,
            },
          ]
        : [],
    ),
    unknown_nodes: unknown.sort(),
  };
  return { ...preview, seen: digest(preview) };
}

/** What the person must have seen: what is lost or left behind, not counts that move as agents work. */
function digest(preview: Omit<RemovalPreview, "seen">): string {
  const seen = {
    tickets: preview.tickets,
    unmerged: preview.unmerged.map((u) => [u.node, u.branch, u.worktree, u.uncommitted > 0]),
    pulls: preview.pull_requests.map((p) => p.url),
    unknown: preview.unknown_nodes,
  };
  return createHash("sha256").update(JSON.stringify(seen)).digest("hex").slice(0, 16);
}

async function lookOn(
  { store, runtime, topology }: PreviewOptions,
  project: Project,
  node: string,
  runs: readonly Run[],
): Promise<NodeFindings> {
  const { exec, must } = nodeCommands(runtime, node);
  const configured = clonePath(
    project,
    node,
    nodeAliases(topology, topology.node(node), project.default_node ?? node),
  );
  const clone = expandHome(configured, await nodeHome(must, node, [configured]));
  const unmerged: UnmergedWork[] = [];

  const paths = [
    ...new Set(runs.flatMap((r) => (r.worktree && r.cleaned_at === undefined ? [r.worktree] : []))),
  ];
  const ticketOf = new Map(runs.map((r) => [r.worktree, r.ticket]));
  const worktrees: string[] = [];
  const onBranch = new Map<string, { worktree: string; uncommitted: number }>();
  if (paths.length > 0) {
    const listed = await must("worktree", ["sh", "-c", WORKTREES_SCRIPT, "sh", ...paths]);
    for (const line of lines(listed.stdout)) {
      const [changes, commits, branch, ...rest] = line.split(" ");
      const worktree = rest.join(" ");
      const uncommitted = Number(changes);
      worktrees.push(worktree);
      if (branch !== undefined && branch !== "-") {
        onBranch.set(branch, { worktree, uncommitted });
      } else if (uncommitted > 0 || commits !== "0") {
        unmerged.push({
          node,
          ticket: ticketOf.get(worktree) ?? null,
          branch: null,
          commits: count(commits),
          uncommitted,
          worktree,
        });
      }
    }
  }

  if ((await exec("clone", ["test", "-e", `${clone}/.git`])).code === 0) {
    // Merged meanwhile on the forge: without an answer, what the clone knows holds.
    await exec("fetch", ["git", "-C", clone, "fetch", "--prune", "--quiet", "origin"], {
      timeoutSeconds: FETCH_TIMEOUT,
    }).catch(() => {});
    const listed = await must("worktree", [
      "sh",
      "-c",
      BRANCHES_SCRIPT,
      "sh",
      clone,
      baseRef(project),
      project.key_prefix,
      project.base_branch ?? "",
    ]);
    for (const line of lines(listed.stdout)) {
      const [branch = "", head, ahead] = line.split(" ");
      const ticket = branch.slice("board/".length);
      if (keyNumber(project.key_prefix, ticket) === undefined) continue;
      const pr = store.prs.get(project.slug, ticket);
      const isMerged = pr?.state === "merged" && (pr.head === head || pr.pushed === head);
      const commits = isMerged ? 0 : count(ahead);
      const at = onBranch.get(branch);
      onBranch.delete(branch);
      if (commits === 0 && !at?.uncommitted) continue;
      unmerged.push({
        node,
        ticket,
        branch,
        commits,
        uncommitted: at?.uncommitted ?? 0,
        worktree: at?.worktree ?? null,
      });
    }
  }
  // Worktrees whose branch the clone doesn't list, or isn't a ticket's: only what isn't committed goes.
  for (const [branch, { worktree, uncommitted }] of onBranch) {
    if (uncommitted === 0) continue;
    const ticket = ticketOf.get(worktree) ?? null;
    unmerged.push({ node, ticket, branch, commits: null, uncommitted, worktree });
  }
  return { worktrees, unmerged };
}

function count(text: string | undefined): number | null {
  return text !== undefined && /^\d+$/.test(text) ? Number(text) : null;
}

function lines(text: string): string[] {
  return text.split("\n").filter((l) => l !== "");
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
