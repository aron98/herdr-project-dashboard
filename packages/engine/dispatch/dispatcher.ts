/**
 * The dispatcher (§7.1, §7.6): whenever something relevant changes, and at
 * least every 30 seconds, it starts runs for the ready tickets of every
 * project, in dispatch order, while the limits allow; rework runs for
 * tickets a review sent back (§8.3); and review runs for tickets that
 * entered a state with a `review` effect (§8.2). It also moves on tickets a
 * stored review left behind (§8.2 step 4), in the background since that
 * can merge a branch, and cleans up the worktrees of tickets closed for
 * `keep_worktrees` (§6.3), waiting longer after each failure.
 */

import type { AccountMark, EndingRun, Project, Run } from "@herdr-board/core";
import type { GitHubAppService } from "../forge/github/credentials.ts";
import type { NodesResponse, NodesService } from "../nodes/service.ts";
import type { Topology } from "../nodes/topology.ts";
import type { NodeRuntime } from "../runtime/types.ts";
import { type Store, UnknownProjectError } from "../store/store.ts";
import { AccountsExhaustedError, type PendingWait, type Unroutable } from "./accounts.ts";
import { restartRun } from "./actions.ts";
import { type ChatStart, startChatRun } from "./chat.ts";
import { CleanupRetries, cleanupClosedTerminals, cleanupWorktrees } from "./cleanup.ts";
import { dropRefusedGrants, SignOffError } from "./elevation.ts";
import { pendingHandoffs, startHandoff } from "./handoff.ts";
import { integrateOptions } from "./integrate.ts";
import { PauseEnder } from "./pause.ts";
import { planDispatch, raiseNodeUnreachable } from "./placement.ts";
import { startPlanRun } from "./plan.ts";
import {
  endStrandedReviews,
  planReview,
  type ReviewPlanOptions,
  settleReviews,
  startReviewRun,
} from "./review.ts";
import { planRework, startReworkRun } from "./rework.ts";
import { type StartRunOptions, type StartRunResult, startRun } from "./start.ts";

/** How often the dispatcher looks at least (§7.1). */
export const DISPATCH_INTERVAL_MS = 30_000;

/** Runs one pass may start per project, so a bug can't start runs without end. */
const MAX_STARTS_PER_PASS = 100;

export interface DispatcherOptions {
  store: Store;
  runtime: NodeRuntime;
  /** Node reachability (§7.3); the dispatcher uses its latest check. */
  nodes: Pick<NodesService, "latest" | "check"> & { topology: Topology };
  configDir: string;
  /**
   * `BOARD_URL` for agents; a function of the run's node when it depends on
   * the node (§7.6) or is known only once the server listens.
   */
  engineUrl: StartRunOptions["engineUrl"];
  now?: () => Date;
  intervalMs?: number;
  /** Errors of a pass. Logs to stderr by default. */
  onError?: (error: unknown) => void;
  delivery?: StartRunOptions["delivery"];
  /** The board's GitHub App (§8.6), for pushes when a review closes a ticket. */
  github?: GitHubAppService | undefined;
  /**
   * The accounts marked unavailable after a usage limit (§7.11); the store's
   * (`runtime/accounts.json`) by default.
   */
  accountMarks?: () => readonly AccountMark[];
  /**
   * Called for each chat run that started (§9.3), also a hand-off's, with
   * its task's delivery: the person's messages come after it.
   */
  onChatRun?: (run: Run, delivered: Promise<void>) => void;
  /** Runs one pass may start per project of each kind; 100 by default. */
  maxStartsPerPass?: number;
  /** Ends a chat as the person does (§9.3), for a pause that ends agents (§7.1). */
  endChat?: (chat: string) => Promise<unknown>;
  /** Cleans up what deleted projects left on nodes that are back (§7.1); each pass. */
  cleanRemoved?: () => Promise<void>;
}

export class Dispatcher {
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: (() => void) | undefined;
  /** The pass under way, and whether another was asked for meanwhile. */
  private running: Promise<StartRunResult[]> | undefined;
  private again = false;
  private stopped = false;
  /**
   * Passes, restarts, planning and chat starts take turns, so each checks the
   * limits (§7.4) with the runs the one before started (D60).
   */
  private turn: Promise<unknown> = Promise.resolve();
  /** Background task deliveries (`task = "send"`). */
  private readonly deliveries = new Set<Promise<void>>();
  /**
   * Moves of tickets a stored review left behind, by project, under way in
   * the background: one may integrate a branch, which mustn't hold up the
   * pass (and dispatch for every project) for the length of a merge.
   */
  private readonly settling = new Map<string, Promise<void>>();
  /** Runs whose cleanup (terminal or worktree) failed, tried again after a growing wait. */
  private readonly cleanupRetries = new CleanupRetries();
  private readonly now: () => Date;
  private readonly onError: (error: unknown) => void;
  /** The runs and hand-offs reported as unable to start, with the reason ({@link reportOnce}). */
  private readonly unroutable = new Map<string, string>();

  /** Ends the agents of projects paused with "end them now" (§7.1). */
  private readonly pauseEnder: PauseEnder;

  /** The accounts' marks for routing (§7.11). */
  private readonly accountMarks: () => readonly AccountMark[];

  constructor(private readonly options: DispatcherOptions) {
    this.now = options.now ?? (() => new Date());
    this.onError = options.onError ?? ((error) => console.error("dispatcher:", error));
    this.accountMarks =
      options.accountMarks ?? (() => options.store.accounts?.marks(this.now()) ?? []);
    this.pauseEnder = new PauseEnder({
      store: options.store,
      runtime: options.runtime,
      topology: options.nodes.topology,
      now: this.now,
      endChat: options.endChat,
      onError: this.onError,
    });
  }

  /** Runs a pass now, after every change, and every `intervalMs`, until {@link stop}. */
  start(): void {
    this.stopped = false;
    this.unsubscribe?.();
    this.unsubscribe = this.options.store.changes.subscribe(() => this.poke());
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = setInterval(() => this.poke(), this.options.intervalMs ?? DISPATCH_INTERVAL_MS);
    this.poke();
  }

  /** Stops; resolves once the pass under way is over. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    this.again = false;
    await this.running?.catch(() => {});
    await this.settled();
  }

  /** Whether a pass, a move of a reviewed ticket or a task's delivery is under way (§4.6). */
  get busy(): boolean {
    return this.running !== undefined || this.settling.size > 0 || this.deliveries.size > 0;
  }

  /** Asks for a pass; one under way is followed by one more. */
  poke(): void {
    if (this.stopped) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.pass().catch(this.onError);
  }

  /**
   * Restarts a run (§7.8, `POST /v1/runs/:id/restart`): ends it if it is
   * still under way and starts a new one for its ticket, or with a planning
   * run's request. Throws a
   * `RunActionError` when the run can't be restarted.
   */
  async restart(run: Run): Promise<StartRunResult> {
    const result = await this.inTurn(async () =>
      restartRun(
        {
          ...this.startOptions(),
          ...(run.kind === "plan" ? { reachability: await this.reachability() } : {}),
        },
        run,
      ),
    );
    if (result.started) this.track(result.delivered);
    return result;
  }

  /**
   * Starts a planning run for `prompt` (§9.1, `POST /v1/projects/:slug/plan`)
   * in the dispatcher's turn, so its capacity check can't race a pass or a
   * restart. Throws a `PlanError` when the run can't start.
   */
  async plan(project: Project, prompt: string): Promise<StartRunResult> {
    const result = await this.inTurn(async () => {
      const reachability = await this.reachability();
      const current = this.startable(project);
      return startPlanRun({ ...this.startOptions(), reachability }, current, prompt);
    });
    if (result.started) this.track(result.delivered);
    return result;
  }

  /**
   * Starts a chat run (§9.3) in the dispatcher's turn, as {@link plan} does.
   * Throws a `ChatError` or a `PlanError` when it can't start.
   */
  async chat(project: Project, start: ChatStart): Promise<StartRunResult> {
    const result = await this.inTurn(async () => {
      const reachability = await this.reachability();
      const current = this.startable(project);
      return startChatRun({ ...this.startOptions(), reachability }, current, start);
    });
    if (result.started) this.chatStarted(result);
    return result;
  }

  /** The project as it is now; refused once it is being deleted, or gone (§7.1). */
  private startable({ slug }: Project): Project {
    const { store } = this.options;
    const project = store.isRemoving(slug) ? undefined : store.project(slug);
    if (project === undefined) throw new UnknownProjectError(slug);
    return project;
  }

  /** Ends the agents a pause is to end (§7.1); resolves with those that couldn't be yet. */
  endPaused(project: string): Promise<EndingRun[]> {
    return this.pauseEnder.end(project);
  }

  /** Runs `work` while nothing of the project is starting or being moved on by a pass (§7.1). */
  whileIdle<T>(project: string, work: () => Promise<T>): Promise<T> {
    return this.inTurn(async () => {
      await this.settling.get(project);
      return work();
    });
  }

  private chatStarted(result: Extract<StartRunResult, { started: true }>): void {
    this.track(result.delivered);
    this.options.onChatRun?.(result.run, result.delivered);
  }

  /** Resolves once the moves of left-behind reviews under way are done; for tests. */
  async settled(): Promise<void> {
    while (this.settling.size > 0) await Promise.allSettled([...this.settling.values()]);
  }

  /** Resolves once every `send` task delivery started so far has settled; for tests. */
  async delivered(): Promise<void> {
    while (this.deliveries.size > 0) await Promise.allSettled([...this.deliveries]);
  }

  /**
   * One pass over every project: starts runs for ready tickets in dispatch
   * order while the limits allow (§7.2–§7.4). Passes never overlap; a pass
   * asked for during one runs after it. Resolves with what it started.
   */
  pass(): Promise<StartRunResult[]> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    const run = this.inTurn(() => this.passOnce()).finally(() => {
      this.running = undefined;
      if (this.again && !this.stopped) {
        this.again = false;
        this.poke();
      }
    });
    this.running = run;
    return run;
  }

  /** Runs `work` after the pass or restart under way. */
  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.turn.catch(() => {}).then(work);
    this.turn = result.catch(() => {});
    return result;
  }

  /**
   * Raises the notices of tickets whose review or rework run waits for a
   * capability their worktree's node lacks (§7.3); once each, as for an
   * implementation run.
   */
  private async raiseWaiting(
    project: Project,
    waiting: NonNullable<ReviewPlanOptions["waiting"]>,
  ): Promise<void> {
    for (const { ticket, reason } of waiting) {
      try {
        await raiseNodeUnreachable(this.options.store, project, ticket, this.now(), reason);
      } catch (error) {
        this.onError(error);
      }
    }
  }

  private async passOnce(): Promise<StartRunResult[]> {
    const { store, nodes } = this.options;
    const results: StartRunResult[] = [];
    const reachability = await this.reachability();
    // What waits for an account this pass, for the accounts_exhausted item (§11).
    const waits: PendingWait[] = [];
    // Projects where a loop stopped at the cap: their earlier waits are kept.
    const cutShort = new Set<string>();
    const max = this.options.maxStartsPerPass ?? MAX_STARTS_PER_PASS;
    for (const listed of store.projects()) {
      // Review runs whose ticket has left review end first, freeing their slot (§8.2).
      const current = store.project(listed.slug);
      if (current) {
        try {
          await endStrandedReviews(this.startOptions(), current);
        } catch (error) {
          this.onError(error);
        }
        // A review stored without its move (the engine stopped between the two).
        if (!store.isRemoving(current.slug)) this.settle(current);
        await this.pauseEnder.end(current.slug).catch(this.onError);
        // A grant never outlives the sandbox (§7.12).
        await dropRefusedGrants(store, current);
        // Hand-offs after a usage limit come before anything new (§7.11).
        await this.startHandoffs(current, reachability, waits, results);
      }
      // Rework runs (§8.3) come before new tickets: they finish work under way.
      let lastRework: PendingWait[] = [];
      for (let i = 0; ; i++) {
        if (i >= max) {
          // Stopped at the cap: the last plan's waits stand, and the earlier ones.
          waits.push(...lastRework);
          cutShort.add(listed.slug);
          break;
        }
        if (this.stopped) break;
        const project = store.project(listed.slug);
        // Nothing starts in a paused project (§7.1).
        if (!project || store.pauseOf(project.slug) !== undefined) break;
        const waiting: ReviewPlanOptions["waiting"] = [];
        const routing = this.accounts();
        const next = planRework(store, project, {
          topology: nodes.topology,
          reachability,
          waiting,
          ...routing,
        });
        await this.raiseWaiting(project, waiting);
        this.reportUnroutable(project.slug, routing.unroutable);
        // The last plan, which found nothing more to start, saw every wait.
        if (!next) {
          waits.push(...routing.accountWaits);
          break;
        }
        lastRework = routing.accountWaits;
        const result = await this.startPlanned(project.slug, () =>
          startReworkRun(this.startOptions(), project, next),
        );
        // No account fits it any more: it stays where it is, as when planned so.
        if (result === undefined) continue;
        results.push(result);
        if (result.started) this.track(result.delivered);
        else if ("error" in result)
          this.onError(new Error(`run ${result.run.id}: ${result.error}`));
      }
      let lastNew: PendingWait[] = [];
      for (let i = 0; ; i++) {
        if (i >= max) {
          // Stopped at the cap: the last plan's waits stand, and the earlier ones.
          waits.push(...lastNew);
          cutShort.add(listed.slug);
          break;
        }
        if (this.stopped) break;
        const project = store.project(listed.slug);
        // Nothing starts in a paused project (§7.1).
        if (!project || store.pauseOf(project.slug) !== undefined) break;
        const routing = this.accounts();
        const plan = await planDispatch(store, project, {
          topology: nodes.topology,
          reachability,
          ...routing,
        });
        this.reportUnroutable(project.slug, routing.unroutable);
        const next = plan.next;
        if (!next) {
          waits.push(...routing.accountWaits);
          break;
        }
        lastNew = routing.accountWaits;
        const result = await this.startPlanned(project.slug, () =>
          startRun(this.startOptions(), project, next),
        );
        // No account fits it any more: it stays where it is, as when planned so.
        if (result === undefined) continue;
        results.push(result);
        if (result.started) this.track(result.delivered);
        else if ("error" in result)
          this.onError(new Error(`run ${result.run.id}: ${result.error}`));
      }
      // Review runs (§8.2), from their own limit, `max_reviewers` (§7.4).
      let lastReview: PendingWait[] = [];
      for (let i = 0; ; i++) {
        if (i >= max) {
          // Stopped at the cap: the last plan's waits stand, and the earlier ones.
          waits.push(...lastReview);
          cutShort.add(listed.slug);
          break;
        }
        if (this.stopped) break;
        const project = store.project(listed.slug);
        // Nothing starts in a paused project (§7.1).
        if (!project || store.pauseOf(project.slug) !== undefined) break;
        const waiting: ReviewPlanOptions["waiting"] = [];
        const routing = this.accounts();
        const next = planReview(store, project, {
          topology: nodes.topology,
          reachability,
          waiting,
          ...routing,
        });
        await this.raiseWaiting(project, waiting);
        this.reportUnroutable(project.slug, routing.unroutable);
        if (!next) {
          waits.push(...routing.accountWaits);
          break;
        }
        lastReview = routing.accountWaits;
        const result = await this.startPlanned(project.slug, () =>
          startReviewRun(this.startOptions(), project, next),
        );
        // No account fits it any more: it stays where it is, as when planned so.
        if (result === undefined) continue;
        results.push(result);
        if (result.started) this.track(result.delivered);
        else if ("error" in result)
          this.onError(new Error(`run ${result.run.id}: ${result.error}`));
      }
      // Finished terminals of closed tickets, and worktrees of tickets
      // closed for `keep_worktrees` (§6.3).
      const closed = store.project(listed.slug);
      if (closed && !this.stopped) {
        const cleanup = {
          store,
          runtime: this.options.runtime,
          now: this.now,
          reachability,
          retries: this.cleanupRetries,
        };
        await cleanupClosedTerminals(cleanup, closed, this.onError);
        await cleanupWorktrees(cleanup, closed, this.onError);
      }
    }
    if (!this.stopped) await this.options.cleanRemoved?.().catch(this.onError);
    if (!this.stopped) store.accounts?.setWaiting(waits, this.now(), cutShort);
    return results;
  }

  /**
   * Starts the project's waiting hand-offs (§7.11), the longest-waiting
   * first. One for which no account fits waits, noted in `waits`; one that
   * can't start for another reason (its node, the limits, no account that
   * could ever take it) is reported and tried again by the next pass.
   */
  private async startHandoffs(
    project: Project,
    reachability: NodesResponse | undefined,
    waits: PendingWait[],
    results: StartRunResult[],
  ): Promise<void> {
    for (const run of pendingHandoffs(this.options.store, project)) {
      if (this.stopped) return;
      // In a paused project only the chats go on, which the person may also open (§7.1).
      const isPaused = this.options.store.pauseOf(project.slug) !== undefined;
      if (isPaused && (run.kind !== "chat" || this.options.store.isRemoving(project.slug)))
        continue;
      const current = this.options.store.project(project.slug) ?? project;
      let outcome: Awaited<ReturnType<typeof startHandoff>>;
      try {
        outcome = await startHandoff({ ...this.startOptions(), reachability }, current, run);
      } catch (error) {
        this.onError(error);
        continue;
      }
      // Cancelled, taken over or moved on while another hand-off started.
      // One refused for its sets has its agent_stopped item (§7.12).
      if ("dropped" in outcome || "refused" in outcome) continue;
      if ("waits" in outcome) {
        waits.push({
          project: project.slug,
          ticket: run.ticket,
          title:
            run.chat !== undefined
              ? (this.options.store.chats.get(run.chat)?.record.title ?? null)
              : (outcome.ticket?.title ?? null),
          ...(run.chat !== undefined ? { chat: run.chat } : {}),
          run_kind: run.kind,
          run: run.id,
          handoff: true,
          until: outcome.waits,
        });
      } else if ("started" in outcome) {
        const result = outcome.started;
        results.push(result);
        if (result.started && result.run.kind === "chat") this.chatStarted(result);
        else if (result.started) this.track(result.delivered);
        else if ("error" in result)
          this.onError(new Error(`run ${result.run.id}: ${result.error}`));
      } else {
        // Its run raises no agent_stopped (§11), so this is the only word of it.
        this.reportOnce(
          `handoff/${run.id}`,
          outcome.held,
          `${run.ticket ?? project.slug}: the hand-off of its ${run.kind} run ${run.id} can't start: ${outcome.held}`,
        );
      }
    }
  }

  /**
   * Moves on, in the background, the tickets of `project` a stored review
   * left in their review state (§8.2 step 4), unless that is under way for
   * the project already. A move it makes is a change, which asks for
   * another pass.
   */
  private settle(project: Project): void {
    if (this.settling.has(project.slug)) return;
    const { store, runtime, nodes } = this.options;
    const work = settleReviews(
      store,
      project,
      this.now(),
      integrateOptions(store, runtime, nodes.topology, this.options.github),
    )
      .then(() => {})
      .catch(this.onError)
      .finally(() => this.settling.delete(project.slug));
    this.settling.set(project.slug, work);
  }

  /** The latest node check (§7.3), or a new one when there is none yet. */
  private async reachability(): Promise<NodesResponse | undefined> {
    const { nodes } = this.options;
    const latest = nodes.latest();
    if (latest !== undefined) return latest;
    try {
      return await nodes.check();
    } catch (error) {
      this.onError(error);
      return undefined;
    }
  }

  /**
   * Starts a planned run; `undefined` when its project was paused (§7.1),
   * no account fits it any more (§7.11), or when its ticket asks for a set that needs sign-off since
   * (§7.12). The marks and the time are read again at the start, so an
   * account marked since the plan leaves the ticket ready (or the review or
   * rework waiting), as if the plan had passed over it, rather than being an
   * engine error. Nothing is recorded or ended for it: the start routes
   * before it records the run, and a rework run before it ends the runs it
   * replaces.
   */
  private async startPlanned(
    project: string,
    start: () => Promise<StartRunResult>,
  ): Promise<StartRunResult | undefined> {
    // Paused since it was planned.
    if (this.options.store.pauseOf(project) !== undefined) return undefined;
    try {
      return await start();
    } catch (error) {
      if (error instanceof AccountsExhaustedError || error instanceof SignOffError) {
        return undefined;
      }
      throw error;
    }
  }

  /**
   * The time and the accounts' marks, for routing (§7.11), and a list for
   * the runs no account could ever take ({@link reportUnroutable}).
   */
  private accounts(): {
    now: Date;
    accountMarks: readonly AccountMark[];
    unroutable: Unroutable[];
    accountWaits: PendingWait[];
  } {
    return {
      now: this.now(),
      accountMarks: this.accountMarks(),
      unroutable: [],
      accountWaits: [],
    };
  }

  /**
   * Reports the runs of a project that no account could ever take (§7.11),
   * a configuration error validation should have caught, so the person sees
   * why the ticket doesn't move: once each, again only when the reason changes.
   */
  private reportUnroutable(project: string, unroutable: readonly Unroutable[]): void {
    for (const { ticket, kind, message } of unroutable) {
      this.reportOnce(
        `${project}/${ticket}/${kind}`,
        message,
        `${ticket}: its ${kind} run can't start: ${message}`,
      );
    }
  }

  /** Reports why the run of `key` can't start, unless `reason` was its last one reported. */
  private reportOnce(key: string, reason: string, text: string): void {
    if (this.unroutable.get(key) === reason) return;
    this.unroutable.set(key, reason);
    this.onError(new Error(text));
  }

  private startOptions(): StartRunOptions {
    const { store, runtime, nodes, configDir, engineUrl, delivery } = this.options;
    return {
      store,
      runtime,
      topology: nodes.topology,
      configDir,
      engineUrl,
      now: this.now,
      ...(delivery ? { delivery } : {}),
      accountMarks: this.accountMarks,
    };
  }

  private track(delivery: Promise<void>): void {
    const tracked = delivery.catch(this.onError).finally(() => this.deliveries.delete(tracked));
    this.deliveries.add(tracked);
  }
}
