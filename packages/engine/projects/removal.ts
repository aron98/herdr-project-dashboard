/**
 * Deleting a project (§7.1): it is named what it holds, then the project
 * goes from the data folder in one commit, and its terminals and worktrees
 * from its nodes. What is still to be cleaned up is written down before
 * anything goes (`runtime/removals.json`), so an engine that was stopped, or a
 * node that couldn't be reached, is cleaned up when it is back.
 *
 * The clone and the branches stay, and so do the forge's pull requests
 * unless the person asks for them to be closed, and every issue.
 */
import type { Project, RemovalPreview, RemovalRecord, RemovalResult, Run } from "@herdr-board/core";
import { ApiError, notFound } from "../api/errors.ts";
import {
  chatWorktreePath,
  expandHome,
  nodeCommands,
  nodeHome,
  planWorktreePath,
  reviewWorktreePath,
  worktreePath,
} from "../dispatch/checkout.ts";
import { CleanupRetries, REMOVE_IF_WORKTREE_SCRIPT } from "../dispatch/cleanup.ts";
import type { Dispatcher } from "../dispatch/dispatcher.ts";
import { reachableNodes } from "../dispatch/reachable.ts";
import { PROJECT_LABEL } from "../dispatch/start.ts";
import { removeTerminal } from "../dispatch/terminals.ts";
import { type ForgeContext, forgeOf } from "../forge/forges.ts";
import type { PullRequestFollower } from "../forge/pull-requests.ts";
import { RUN_LABEL } from "../nodes/service.ts";
import type { Topology } from "../nodes/topology.ts";
import type { Scheduler } from "../schedule/scheduler.ts";
import { type Store, StoreConflictError } from "../store/store.ts";
import type { SyncService } from "../sync/service.ts";
import { previewRemoval } from "./preview.ts";

export interface ProjectRemoverOptions extends ForgeContext {
  store: Store;
  topology: Topology;
  dispatcher: Pick<Dispatcher, "whileIdle">;
  pullRequests: Pick<PullRequestFollower, "settled">;
  scheduler: Pick<Scheduler, "forget" | "readable">;
  sync: Pick<SyncService, "hold">;
  now: () => Date;
  onError?: (error: unknown) => void;
}

/** What the person confirmed (§13.3, `DELETE /v1/projects/:slug`). */
export interface RemovalRequest {
  /** The project's name or slug, as they typed it. */
  name: string;
  /** The preview's `seen`; left out, nothing was shown yet. */
  seen?: string | undefined;
  closePullRequests: boolean;
}

/** Shell snippet: remove the worktree `$1`, and the project's folder `$2` around it once it is empty. */
const REMOVE_WORKTREE_SCRIPT = [
  `(${REMOVE_IF_WORKTREE_SCRIPT}\n) || exit`,
  'd=$(dirname "$1")',
  '[ "$(basename "$d")" = "$2" ] && rmdir "$d" 2>/dev/null',
  "true",
].join("\n");

export class ProjectRemover {
  private readonly retries = new CleanupRetries();
  /** The clean-ups, one at a time: the API's and the dispatcher's are of the same nodes. */
  private cleaning: Promise<unknown> = Promise.resolve();
  private readonly onError: (error: unknown) => void;

  constructor(private readonly options: ProjectRemoverOptions) {
    this.onError = options.onError ?? ((error) => console.error("deleting a project:", error));
  }

  preview(slug: string): Promise<RemovalPreview> {
    return previewRemoval({ ...this.options, onError: this.onError }, this.project(slug));
  }

  /** Deletes a project the person confirmed; refused before anything changes. */
  remove(slug: string, request: RemovalRequest): Promise<RemovalResult> {
    const { store, scheduler, dispatcher, pullRequests, sync } = this.options;
    const project = this.project(slug);
    if (request.name !== project.name && request.name !== slug) {
      throw new ApiError(
        400,
        "wrong_name",
        `type the project's name, ${project.name}, to delete it`,
        { name: project.name },
      );
    }
    store.requireRemovable();
    if (!scheduler.readable) {
      throw new StoreConflictError(
        "invalid_file",
        "runtime/schedules.json is invalid, so the project can't be taken out of it; fix or remove it and restart the engine",
        { path: "runtime/schedules.json" },
      );
    }
    return store.whileRemoving(slug, async () => {
      const preview = await this.preview(slug);
      if (request.seen !== preview.seen) {
        throw new ApiError(
          409,
          "confirmation_required",
          request.seen === undefined
            ? `deleting ${slug} needs a look at what it holds: send the preview's seen`
            : `what ${slug} holds changed since it was shown; look at it again`,
          { preview },
        );
      }
      // Neither follows the project from here on; what they are at ends first.
      await pullRequests.settled();
      const release = await sync.hold(slug);
      let record: RemovalRecord;
      let closed: RemovalPreview["pull_requests"];
      try {
        closed = request.closePullRequests ? await this.closePulls(project, preview) : [];
        record = await dispatcher.whileIdle(slug, () =>
          store.removeProject(slug, (run) => this.described(run)),
        );
        await scheduler.forget(slug);
      } finally {
        await release();
      }
      return {
        project: slug,
        commit: record.before,
        restore: `git -C ${quoted(store.dataDir)} checkout ${record.before} -- projects/${slug}`,
        waiting_nodes: await this.clean(record),
        closed_pull_requests: closed,
      };
    });
  }

  /**
   * Goes on with deletions an engine stop cut short, before anything of
   * their projects starts again.
   */
  async finish(): Promise<void> {
    const { store, scheduler, sync } = this.options;
    for (const record of store.removals.all()) {
      if (record.stage !== "removing") continue;
      const release = await sync.hold(record.project);
      await store.finishRemoval(record);
      await scheduler.forget(record.project);
      await release();
    }
  }

  /** Cleans up what deleted projects left on nodes that can be reached now. Never throws. */
  async cleanAll(): Promise<void> {
    for (const record of this.options.store.removals.all()) {
      if (record.stage === "cleaning") await this.clean(record);
    }
  }

  /** Removes a deleted project's terminals and worktrees; resolves with the nodes that are left. */
  private clean(record: RemovalRecord): Promise<string[]> {
    const work = this.cleaning.then(() => this.cleanNow(record));
    this.cleaning = work.catch(() => {});
    return work;
  }

  private async cleanNow(given: RemovalRecord): Promise<string[]> {
    const { store, runtime, topology, now } = this.options;
    const record = store.removals
      .all()
      .find((r) => r.project === given.project && r.at === given.at);
    if (record === undefined) return [];
    const nodes = [...new Set(record.runs.map((r) => r.node))].sort();
    const waiting: string[] = [];
    const cleaned = new Set<string>();
    const reachable = new Set(await reachableNodes(runtime, topology, nodes));
    for (const node of nodes) {
      const key = `${record.project}@${record.at}/${node}`;
      if (!reachable.has(node) || !this.retries.due(key, now())) {
        waiting.push(node);
        continue;
      }
      const runs = record.runs.filter((r) => r.node === node);
      try {
        await this.cleanNode(record.project, node, runs);
        for (const run of runs) cleaned.add(run.id);
        this.retries.succeed(key);
      } catch (error) {
        const next = this.retries.fail(key, now());
        const why = error instanceof Error ? error.message : String(error);
        this.onError(
          new Error(
            `cleaning up the deleted project ${record.project} on ${node} failed (trying again after ${next.toISOString()}): ${why}`,
            { cause: error },
          ),
        );
        waiting.push(node);
      }
    }
    await store.removals.cleaned(record, cleaned);
    return waiting;
  }

  private async cleanNode(
    project: string,
    node: string,
    runs: RemovalRecord["runs"],
  ): Promise<void> {
    const { store, runtime } = this.options;
    const ids = new Set(runs.map((r) => r.id));
    // By run, not by project: another one may have the slug by now.
    for (const terminal of await runtime.list(node, { [PROJECT_LABEL]: project })) {
      if (ids.has(terminal.labels[RUN_LABEL] ?? ""))
        await removeTerminal(runtime, terminal.address);
    }
    const { must } = nodeCommands(runtime, node);
    const configured = [...new Set(runs.flatMap((r) => r.worktree ?? []))];
    const home = await nodeHome(must, node, configured);
    for (const worktree of new Set(configured.map((path) => expandHome(path, home)))) {
      // A project put back from the history works in the same place.
      const isUsed = store
        .runs()
        .some((r) => r.node === node && r.worktree === worktree && r.cleaned_at === undefined);
      if (!isUsed) {
        await must("worktree", ["sh", "-c", REMOVE_WORKTREE_SCRIPT, "sh", worktree, project]);
      }
    }
  }

  /** A run as its clean-up needs it: also where a start that was cut short was making its worktree. */
  private described(run: Run): RemovalRecord["runs"][number] {
    const root = this.options.store.global?.worktree_root;
    const { id, node, project, ticket, kind } = run;
    const planned =
      kind === "chat"
        ? chatWorktreePath(root, project, id)
        : kind === "plan"
          ? planWorktreePath(root, project, id)
          : kind === "review"
            ? reviewWorktreePath(root, project, ticket as string)
            : worktreePath(root, project, ticket as string);
    return { id, node, worktree: run.cleaned_at !== undefined ? null : (run.worktree ?? planned) };
  }

  /** Closes the project's open pull requests; one that can't be closed refuses the deletion. */
  private async closePulls(
    project: Project,
    preview: RemovalPreview,
  ): Promise<RemovalPreview["pull_requests"]> {
    if (preview.pull_requests.length === 0) return [];
    const closed: RemovalPreview["pull_requests"] = [];
    const repo = forgeOf(this.options, project);
    for (const pull of preview.pull_requests) {
      try {
        if (repo === undefined) throw new Error("the project's settings no longer name its forge");
        await (await repo.pulls()).update(pull.number, { state: "closed" });
        await this.options.store.prs.update(
          project.slug,
          pull.ticket,
          (record) =>
            record && {
              ...record,
              state: "closed",
              closed_by_board: true,
              closed_at: this.options.now().toISOString(),
            },
        );
        closed.push(pull);
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        const before =
          closed.length === 0 ? "" : `; closed: ${closed.map((p) => p.url).join(", ")}`;
        throw new ApiError(
          502,
          "pr_close_failed",
          `nothing was deleted: ${pull.url} couldn't be closed: ${why}${before}`,
          { pull_request: pull, closed },
        );
      }
    }
    return closed;
  }

  private project(slug: string): Project {
    const project = this.options.store.project(slug);
    if (!project) throw notFound(`unknown project: ${slug}`, { project: slug });
    return project;
  }
}

/** A path for the person to paste in a shell. */
function quoted(path: string): string {
  return /^[\w./~-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`;
}
