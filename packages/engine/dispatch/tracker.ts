/**
 * Tracking runs (§7.8): the engine follows `hc events --label
 * board.project=<slug>` for every project and maps its agents' statuses onto
 * their runs with the rules of `trackRun` (core). A `turn` to `idle` or
 * `done` starts the stop grace; a run still resting without a submission
 * when it runs out is `stopped`, and goes on when its agent works again while
 * nothing came after it ({@link canGoOn}). The inbox derives `agent_blocked` and
 * `agent_stopped` from the runs' states.
 *
 * Reconciliation: at start-up and whenever a subscription starts over with a
 * snapshot (after the connection was lost, herdr-core restarted or dropped
 * events, or a worker came back), the tracker lists the terminals on the
 * nodes of the project's unfinished runs and matches them to the runs by the
 * `board.run` label. A run whose node listed no terminal for it fails; a run
 * on a worker whose machine herdr-core isn't connected to (`machines()`) is
 * left until it is, as a listing of it is stale. A run on a node the config
 * no longer has fails.
 */
import {
  isResting,
  isRunInProgress,
  isRunResting,
  type Run,
  type RunObservation,
  stopGraceMs,
  trackRun,
} from "@herdr-board/core";
import { RUN_LABEL } from "../nodes/service.ts";
import type { Topology } from "../nodes/topology.ts";
import type {
  EventCursor,
  EventStream,
  NodeRuntime,
  RuntimeEvent,
  TerminalAddress,
  TerminalInfo,
} from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { inTurn } from "./actions.ts";
import type { LimitSeen } from "./handoff.ts";
import { clearSignIn, type SignInSeen } from "./sign-in.ts";
import { canGoOn } from "./standing.ts";
import { PROJECT_LABEL } from "./start.ts";

/** How long after an agent became blocked its screen is read again, when it showed no sign-in screen (§7.8). */
export const SIGN_IN_AGAIN_MS = 3_000;

/** How long the tracker waits before subscribing again after a stream ended. */
export const RECONNECT_MS = 2_000;

export interface RunTrackerOptions {
  store: Store;
  runtime: NodeRuntime;
  /** The nodes, to tell which worker machine a run's node is (§4.3). */
  topology: Topology;
  now?: () => Date;
  /** Errors while tracking. Logs to stderr by default. */
  onError?: (error: unknown) => void;
  /** Milliseconds before subscribing again after a stream ended; {@link RECONNECT_MS} by default. */
  reconnectMs?: number;
  /** The stop grace of a project's runs; its `stop_grace` (§12) by default. */
  stopGraceMs?: (project: string) => number;
  /**
   * Looks for a usage-limit message in the terminal of a run that rests, is
   * blocked or ended without a submission (§7.11), and ends the run for its
   * hand-off when there is one; resolves with whether it did. `seen` tells
   * how long the message may have been there ({@link LimitSeen}). None by
   * default.
   */
  limitCheck?: (run: Run, terminal: TerminalAddress, seen: LimitSeen) => Promise<boolean>;
  /**
   * Notes on a run that rests, is blocked or ended without a submission
   * whether its agent stands at its sign-in screen (§7.8). None by default.
   */
  signInCheck?: (run: Run, terminal: TerminalAddress) => Promise<SignInSeen>;
  /** Milliseconds before a blocked agent's screen is read again; {@link SIGN_IN_AGAIN_MS} by default. */
  signInAgainMs?: number;
  /**
   * Told what was seen of an unfinished chat run's agent (§9.3), in order,
   * once it is applied to the run: the chat's messages wait for it to rest.
   */
  onChat?: (run: Run, observation: RunObservation) => void;
}

/** The agent statuses at which the engine looks for a usage limit (§7.11). */
const RESTING = new Set(["idle", "done"]);

/** Something seen of a run's terminal, as {@link RunTracker} applies it. */
interface Seen {
  observation: RunObservation;
  address: TerminalAddress | undefined;
  seen: LimitSeen;
}

interface Subscription {
  stream: EventStream;
  retry?: ReturnType<typeof setTimeout>;
}

/**
 * Whether an observation shows that a resting agent works again: it reports
 * `working`, or reconciliation finds it `blocked`, which it only gets to by
 * working.
 */
function worksAgain(observation: RunObservation): boolean {
  if (observation.type === "found") {
    return observation.state === "working" || observation.state === "blocked";
  }
  return observation.type === "status" && observation.state === "working";
}

export class RunTracker {
  private readonly subscriptions = new Map<string, Subscription>();
  /** Where each project's last stream left off, for the next one (§7.8). */
  private readonly cursors = new Map<string, EventCursor>();
  private readonly graces = new Map<string, ReturnType<typeof setTimeout>>();
  /** Second looks at blocked agents' screens, by run. */
  private readonly secondLooks = new Map<string, ReturnType<typeof setTimeout>>();
  /** The last status word each unfinished run's agent reported. */
  private readonly statuses = new Map<string, string | null>();
  private readonly runsByAddress = new Map<TerminalAddress, string>();
  /**
   * `starting` runs without a terminal when the tracker started: no start of
   * this engine is under way for them, so reconciliation may fail them.
   */
  private readonly orphans = new Set<string>();
  /**
   * Stopped runs whose agent works again, while the engine looks whether
   * they go on ({@link goOn}), with what was seen of them meanwhile.
   */
  private readonly goingOn = new Map<string, Seen[]>();
  /** The looks under way, for {@link idle}. */
  private readonly looks = new Set<Promise<void>>();
  /** Every change is applied in turn, in the order it came. */
  private chain: Promise<void> = Promise.resolve();
  private unsubscribe: (() => void) | undefined;
  private stopped = true;
  /** Settles once the first {@link start} has reconciled, or the tracker stopped. */
  private readonly started: Promise<void>;
  private settleStarted: () => void = () => {};
  private readonly now: () => Date;
  private readonly onError: (error: unknown) => void;

  constructor(private readonly options: RunTrackerOptions) {
    this.now = options.now ?? (() => new Date());
    this.onError = options.onError ?? ((error) => console.error("run tracker:", error));
    this.started = new Promise<void>((resolve) => {
      this.settleStarted = resolve;
    });
  }

  /**
   * Resolves once the runs left from before are reconciled (the first
   * {@link start} is done), or the tracker stopped. The person's actions on
   * runs wait for it, so they act on reconciled states (§7.8).
   */
  reconciled(): Promise<void> {
    return this.started;
  }

  /**
   * Starts following every project's terminals. Each subscription begins
   * with a snapshot, upon which the project's runs are reconciled; resolves
   * once every project's first reconciliation is done (or its stream failed).
   */
  async start(): Promise<void> {
    this.stopped = false;
    const { store } = this.options;
    for (const run of store.runs()) {
      if (run.state === "starting" && run.terminal === null) this.orphans.add(run.id);
    }
    this.unsubscribe?.();
    this.unsubscribe = store.changes.subscribe(() => this.syncProjects());
    try {
      const ready = this.syncProjects();
      await Promise.allSettled(ready);
      await this.idle();
    } finally {
      this.settleStarted();
    }
  }

  /** Stops following; timers are cleared. Run states stay as they are. */
  async stop(): Promise<void> {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const subscription of this.subscriptions.values()) {
      if (subscription.retry !== undefined) clearTimeout(subscription.retry);
      subscription.stream.close();
    }
    this.subscriptions.clear();
    for (const timer of this.graces.values()) clearTimeout(timer);
    this.graces.clear();
    for (const timer of this.secondLooks.values()) clearTimeout(timer);
    this.secondLooks.clear();
    await this.idle();
    this.settleStarted();
  }

  /** Resolves once every change seen so far has been applied; for tests. */
  async idle(): Promise<void> {
    let chain: Promise<void>;
    do {
      chain = this.chain;
      await chain;
      await Promise.all(this.looks);
    } while (chain !== this.chain || this.looks.size > 0);
  }

  /**
   * A run submitted (`board submit`, §7.6): if its agent already rests, the
   * run is `submitted` now; otherwise when it next goes idle.
   */
  submitted(runId: string): void {
    this.enqueue(() =>
      this.apply(runId, { type: "submission", resting: isResting(this.statuses.get(runId)) }),
    );
  }

  /** Reconciles a project's unfinished runs with the terminals on their nodes (§7.8). */
  reconcile(project: string): Promise<void> {
    return this.enqueue(() => this.reconcileNow(project));
  }

  // ── Subscriptions ───────────────────────────────────────────────────────────

  /** Subscribes to new projects and drops removed ones; returns the new streams' readiness. */
  private syncProjects(): Promise<unknown>[] {
    if (this.stopped) return [];
    const slugs = new Set(this.options.store.projects().map((p) => p.slug));
    for (const [slug, subscription] of this.subscriptions) {
      if (slugs.has(slug)) continue;
      if (subscription.retry !== undefined) clearTimeout(subscription.retry);
      subscription.stream.close();
      this.subscriptions.delete(slug);
      // Its runs are no longer followed: their stop graces end with it (§7.8).
      for (const run of this.options.store.runs()) {
        if (run.project === slug) this.forget(run.id);
      }
    }
    const ready: Promise<unknown>[] = [];
    for (const slug of slugs) {
      if (!this.subscriptions.has(slug)) ready.push(this.subscribe(slug));
    }
    return ready;
  }

  /** Follows one project's terminals; resolves once its first snapshot is reconciled. */
  private subscribe(project: string): Promise<void> {
    const cursor = this.cursors.get(project);
    let first: (() => void) | undefined;
    const reconciled = new Promise<void>((resolve) => {
      first = resolve;
    });
    const stream = this.options.runtime.events(
      { labels: { [PROJECT_LABEL]: project }, ...(cursor ? { cursor } : {}) },
      (event) => {
        const done = this.enqueue(() => this.handle(project, event));
        if (event.type === "snapshot" && first) {
          const resolve = first;
          first = undefined;
          void done.then(resolve);
        }
      },
    );
    const subscription: Subscription = { stream };
    this.subscriptions.set(project, subscription);
    stream.ready.catch(() => {});
    void stream.closed.then(({ error }) => {
      first?.();
      if (stream.cursor) this.cursors.set(project, stream.cursor);
      if (this.subscriptions.get(project) !== subscription) return;
      if (error) this.onError(error);
      if (this.stopped) return;
      // The connection was lost: subscribe again; its snapshot reconciles (§7.8).
      subscription.retry = setTimeout(() => {
        if (this.stopped || this.subscriptions.get(project) !== subscription) return;
        this.subscriptions.delete(project);
        if (this.options.store.project(project)) void this.subscribe(project);
      }, this.options.reconnectMs ?? RECONNECT_MS);
    });
    return reconciled;
  }

  private enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.chain.then(work).catch(this.onError);
    this.chain = next;
    return next;
  }

  // ── Events ──────────────────────────────────────────────────────────────────

  private async handle(project: string, event: RuntimeEvent): Promise<void> {
    if (this.stopped) return;
    switch (event.type) {
      case "snapshot":
        // Whatever happened before it is lost (a new subscription, a
        // restarted herdr-core, dropped events): reconcile (§7.8).
        await this.reconcileNow(project);
        return;
      case "created": {
        const id = event.info.labels[RUN_LABEL];
        if (id === undefined) return;
        this.runsByAddress.set(event.terminal, id);
        if (event.info.status) {
          await this.apply(id, { type: "status", state: event.info.status.state }, event.terminal);
        }
        return;
      }
      case "status": {
        const id = this.runOf(event.terminal);
        if (id) {
          await this.apply(
            id,
            { type: "status", state: event.status?.state ?? null },
            event.terminal,
          );
        }
        return;
      }
      case "turn": {
        const id = this.runOf(event.terminal);
        if (id) await this.apply(id, { type: "turn", state: event.state }, event.terminal);
        return;
      }
      case "finished": {
        const id = this.runOf(event.terminal);
        if (id) {
          await this.apply(
            id,
            {
              type: "finished",
              exitCode: event.exitCode,
              signal: event.signal,
              reason: event.reason,
            },
            event.terminal,
          );
        }
        return;
      }
      case "labels": {
        const id = event.labels[RUN_LABEL];
        if (id !== undefined) this.runsByAddress.set(event.terminal, id);
        return;
      }
      default:
        return;
    }
  }

  /** The run a terminal belongs to: by its `board.run` label, else by the run's address. */
  private runOf(address: TerminalAddress): string | undefined {
    const known = this.runsByAddress.get(address);
    if (known !== undefined) return known;
    const { store } = this.options;
    const runs = store.runs().filter((r) => r.terminal === address);
    const run =
      runs.find((r) => isRunInProgress(r)) ??
      runs.find((r) => this.goingOn.has(r.id) || isRunResting(r));
    if (run) this.runsByAddress.set(address, run.id);
    return run?.id;
  }

  /** Applies what was seen of a run's terminal (§7.8): its state, and the stop grace. */
  private async apply(
    id: string,
    observation: RunObservation,
    address?: TerminalAddress,
    seen: LimitSeen = "live",
  ): Promise<void> {
    const { store } = this.options;
    const run = store.run(id);
    if (!run || !isRunInProgress(run)) {
      const look = this.goingOn.get(id);
      if (look !== undefined) look.push({ observation, address, seen });
      else if (run && worksAgain(observation) && canGoOn(store, run)) {
        this.goOn(run, { observation, address, seen });
      } else {
        this.forget(id);
        if (run) await this.noLongerRests(run, observation, address);
      }
      return;
    }
    const terminal = address ?? run.terminal;
    if (terminal !== null && this.atLimitCheck(run, observation)) {
      if (await this.options.limitCheck?.(run, terminal, seen)) {
        // Stopped at a usage limit: its hand-off follows, without the stop grace (§7.11).
        this.forget(id);
        return;
      }
    }
    await this.signIn(run, terminal, observation);
    if (observation.type === "status" || observation.type === "found") {
      this.statuses.set(id, observation.state);
    } else if (observation.type === "turn") {
      this.statuses.set(id, observation.state);
    }
    const tracking = trackRun(run, observation);
    if (tracking.grace === "start") this.startGrace(run);
    else if (tracking.grace === "cancel") this.cancelGrace(id);
    const next = tracking.next;
    if (next === undefined) {
      if (run.kind === "chat") this.options.onChat?.(run, observation);
      return;
    }
    const ends = !isRunInProgress({ state: next.state });
    const at = this.now().toISOString();
    const updated = await store.updateRun(id, (current) => {
      // Another change (a cancel, a start that recorded its terminal) may have come first.
      if (!isRunInProgress(current)) return undefined;
      const terminal = current.terminal ?? address ?? null;
      if (terminal === null && !ends) return undefined;
      return {
        ...current,
        state: next.state,
        terminal,
        ended_at: ends ? at : null,
        ...(next.error !== undefined ? { error: next.error } : {}),
        // Only the stop grace ended it: it may go on (§7.8).
        ...(observation.type === "grace" && next.state === "stopped"
          ? { rested: true as const }
          : {}),
      };
    });
    if (!isRunInProgress(updated)) this.forget(id);
    else if (updated.kind === "chat") this.options.onChat?.(updated, observation);
  }

  /**
   * The agent of a run the stop grace ended works again (§7.8): the run goes
   * on as `working`, with its token, while nothing came after it and its
   * terminal is the same and still runs. That takes its turn among the
   * person's actions on the ticket's runs, so a restart or a cancel under way
   * decides first; it doesn't hold up the other runs' events. What is seen
   * of its terminal meanwhile is applied afterwards.
   */
  private goOn(run: Run, first: Seen): void {
    const seen = [first];
    this.goingOn.set(run.id, seen);
    const look = inTurn(this.options.store, run, (current) => this.takeUp(current))
      .catch((error: unknown) => {
        this.onError(error);
        return false;
      })
      .then((works) =>
        this.enqueue(async () => {
          this.goingOn.delete(run.id);
          if (!works) {
            this.forget(run.id);
            for (const s of seen) await this.noLongerRests(run, s.observation, s.address);
            return;
          }
          for (const s of seen) await this.apply(run.id, s.observation, s.address, s.seen);
        }),
      )
      .finally(() => this.looks.delete(look));
    this.looks.add(look);
  }

  /**
   * The terminal a stopped run's agent rested in ended (§7.8): the agent
   * can't be answered there any more, so the run isn't `rested`, and no view
   * offers Go to agent for it (§7.10).
   */
  private async noLongerRests(
    run: Run,
    observation: RunObservation,
    address: TerminalAddress | undefined,
  ): Promise<void> {
    if (observation.type !== "finished" && observation.type !== "gone") return;
    if (address !== undefined && address !== run.terminal) return;
    await this.options.store.updateRun(run.id, (current) => {
      if (!isRunResting(current)) return undefined;
      const { rested: _, ...rest } = current;
      return rest;
    });
  }

  /** Makes a stopped run `working` again, if it goes on; resolves with whether it did. */
  private async takeUp(run: Run): Promise<boolean> {
    const { store, runtime } = this.options;
    if (this.stopped || !canGoOn(store, run)) return false;
    const terminals = await runtime.list(run.node, { [RUN_LABEL]: run.id });
    const lives = terminals.some(
      (t) => t.address === run.terminal && t.labels[RUN_LABEL] === run.id && t.state === "live",
    );
    if (!lives) return false;
    const taken = await store.updateRun(run.id, (current) => {
      if (!canGoOn(store, current)) return undefined;
      const { rested: _, ...rest } = current;
      return { ...rest, state: "working", ended_at: null };
    });
    return isRunInProgress(taken);
  }

  /**
   * Whether to look for a usage limit (§7.11): the run hasn't submitted, and
   * its agent comes to rest, becomes blocked (not again while it stays so)
   * or its terminal ended; at reconciliation, one found resting or blocked;
   * and once more before the stop grace ends the run, in case the screen
   * wasn't drawn to its end when the agent came to rest. A chat's agent is
   * looked at from its status already, which comes before the turn's event:
   * its rest ends its turn in the chat (§9.3).
   */
  private atLimitCheck(run: Run, observation: RunObservation): boolean {
    if (this.options.limitCheck === undefined || run.submitted_at !== undefined) return false;
    if (run.account === undefined) return false;
    switch (observation.type) {
      case "turn":
        return RESTING.has(observation.state ?? "");
      case "status": {
        const { state } = observation;
        if (state === this.statuses.get(run.id)) return false;
        return state === "blocked" || (run.kind === "chat" && RESTING.has(state ?? ""));
      }
      case "found":
        return observation.state === "blocked" || RESTING.has(observation.state ?? "");
      case "finished":
      case "grace":
        return true;
      default:
        return false;
    }
  }

  /**
   * Looks for the agent's sign-in screen (§7.8) whenever a run without a
   * submission comes to rest, becomes blocked or ended, before its state
   * changes, so its item says so from the start. A blocked agent's screen
   * may not be drawn to its end yet: it is read once more a little later.
   * An agent that works has signed in.
   */
  private async signIn(
    run: Run,
    terminal: TerminalAddress | null,
    observation: RunObservation,
  ): Promise<void> {
    const { signInCheck, store } = this.options;
    if (signInCheck === undefined || run.submitted_at !== undefined || terminal === null) return;
    const { type } = observation;
    const state = "state" in observation ? observation.state : undefined;
    if (state === "working") {
      this.cancelSecondLook(run.id);
      await clearSignIn(store, run.id);
      return;
    }
    if (type === "gone" || type === "submission") return;
    if (type === "status") {
      if (state === this.statuses.get(run.id)) return;
      // A turn's event follows its status, except from `blocked`; a chat rests by its status (§9.3).
      if (state !== "blocked" && run.sign_in === undefined && run.kind !== "chat") return;
    }
    const ended = type === "finished" || type === "grace";
    if (!ended && state !== "blocked" && !RESTING.has(state ?? "")) return;
    this.cancelSecondLook(run.id);
    const seen = await signInCheck(run, terminal);
    if (seen !== false || state !== "blocked" || this.stopped) return;
    const timer = setTimeout(() => {
      this.secondLooks.delete(run.id);
      this.enqueue(async () => {
        const current = store.run(run.id);
        if (this.stopped || current?.state !== "blocked") return;
        await signInCheck(current, terminal);
      });
    }, this.options.signInAgainMs ?? SIGN_IN_AGAIN_MS);
    this.secondLooks.set(run.id, timer);
  }

  private cancelSecondLook(id: string): void {
    clearTimeout(this.secondLooks.get(id));
    this.secondLooks.delete(id);
  }

  private startGrace(run: Run): void {
    if (this.graces.has(run.id) || this.stopped) return;
    const { store } = this.options;
    const ms =
      this.options.stopGraceMs?.(run.project) ??
      stopGraceMs(store.project(run.project), store.global);
    // The agent rests since now; a minute's room, since messages give their reset by the minute.
    const since = new Date(this.now().getTime() - 60_000);
    const timer = setTimeout(() => {
      this.graces.delete(run.id);
      this.enqueue(() => this.apply(run.id, { type: "grace" }, undefined, { since }));
    }, ms);
    this.graces.set(run.id, timer);
  }

  private cancelGrace(id: string): void {
    const timer = this.graces.get(id);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.graces.delete(id);
  }

  /** Drops what the tracker kept about a finished run. */
  private forget(id: string): void {
    this.cancelGrace(id);
    this.cancelSecondLook(id);
    this.statuses.delete(id);
    this.orphans.delete(id);
    for (const [address, run] of this.runsByAddress) {
      if (run === id) this.runsByAddress.delete(address);
    }
  }

  // ── Reconciliation ──────────────────────────────────────────────────────────

  private async reconcileNow(project: string): Promise<void> {
    const { store, runtime } = this.options;
    const own = store.runs().filter((r) => r.project === project);
    const unfinished = await this.failRemovedNodes(own.filter(isRunInProgress));
    // A stopped run's agent may have gone on, or its terminal ended, unseen (§7.8).
    const rested = own.filter((r) => isRunResting(r) && this.knowsNode(r.node));
    if (unfinished.length + rested.length === 0) return;
    const byRun = new Map<string, TerminalInfo>();
    const listed = new Set<string>();
    const reachable = await this.reachableNodes(
      new Set([...unfinished, ...rested].map((r) => r.node)),
    );
    for (const node of reachable) {
      let terminals: TerminalInfo[];
      try {
        terminals = await runtime.list(node, { [PROJECT_LABEL]: project });
      } catch {
        // It can't be listed: its runs wait until it can (a new snapshot).
        continue;
      }
      listed.add(node);
      for (const terminal of terminals) {
        const id = terminal.labels[RUN_LABEL];
        if (id === undefined) continue;
        // A live terminal wins over a finished one of the same run.
        if (!byRun.has(id) || terminal.state === "live") byRun.set(id, terminal);
      }
    }
    for (const listedRun of unfinished) {
      if (!listed.has(listedRun.node)) continue;
      const run = store.run(listedRun.id);
      if (!run || !isRunInProgress(run)) continue;
      const info = byRun.get(run.id);
      // This engine is starting it right now: its start records the terminal.
      const starting = run.terminal === null && !this.orphans.has(run.id);
      if (!info) {
        if (!starting) await this.apply(run.id, { type: "gone" });
        continue;
      }
      this.runsByAddress.set(info.address, run.id);
      if (run.terminal === null && !starting) await this.adopt(run, info.address);
      if (info.state === "finished") {
        await this.apply(
          run.id,
          {
            type: "finished",
            exitCode: info.exitCode,
            signal: info.signal,
            reason: info.reason,
          },
          info.address,
          "late",
        );
      } else {
        await this.apply(
          run.id,
          { type: "found", state: info.status?.state ?? null },
          info.address,
          "late",
        );
      }
    }
    for (const run of rested) {
      if (!listed.has(run.node)) continue;
      const info = byRun.get(run.id);
      if (info?.state !== "live") {
        await this.noLongerRests(run, { type: "gone" }, undefined);
        continue;
      }
      this.runsByAddress.set(info.address, run.id);
      const state = info.status?.state ?? null;
      await this.apply(run.id, { type: "found", state }, info.address, "late");
    }
  }

  /** Whether the config has the node. */
  private knowsNode(node: string): boolean {
    try {
      this.options.topology.node(node);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Ends the runs on a node the config no longer has (§7.8): nothing can
   * list, follow or kill their terminals any more, and left unfinished they
   * would count against `max_agents` for good. A run that submitted is
   * `submitted`, any other `failed`. Returns the other runs.
   */
  private async failRemovedNodes(runs: Run[]): Promise<Run[]> {
    const kept: Run[] = [];
    for (const run of runs) {
      try {
        this.options.topology.node(run.node);
        kept.push(run);
        continue;
      } catch {
        // A node the config no longer has.
      }
      const at = this.now().toISOString();
      await this.options.store.updateRun(run.id, (current) =>
        !isRunInProgress(current)
          ? undefined
          : current.submitted_at !== undefined
            ? { ...current, state: "submitted", ended_at: at }
            : {
                ...current,
                state: "failed",
                ended_at: at,
                error: `its node ${run.node} is no longer in the config, so the engine can't follow or end its agent`,
              },
      );
      this.forget(run.id);
    }
    return kept;
  }

  /**
   * The nodes whose terminals can be listed now: the control node, and
   * workers whose machine herdr-core is connected to. A listing of any other
   * worker answers from what herdr-core last heard of it, or nothing, so its
   * runs can't be judged by it (spike S3). Without the machines' states, only
   * the control node.
   */
  private async reachableNodes(nodes: Set<string>): Promise<string[]> {
    const { runtime, topology } = this.options;
    let states: Map<string, string> | undefined;
    const reachable: string[] = [];
    for (const name of nodes) {
      let machine: string | undefined;
      try {
        machine = topology.node(name).machine;
      } catch {
        continue; // A node the config no longer has.
      }
      if (machine === undefined) {
        reachable.push(name);
        continue;
      }
      if (states === undefined) {
        try {
          states = new Map((await runtime.machines()).map((m) => [m.name, m.state]));
        } catch {
          states = new Map();
        }
      }
      if (states.get(machine) === "connected") reachable.push(name);
    }
    return reachable;
  }

  /** Records the terminal of a run whose start was cut short after `hc run` (an engine crash). */
  private async adopt(run: Run, address: TerminalAddress): Promise<void> {
    await this.options.store.updateRun(run.id, (current) =>
      current.terminal !== null || !isRunInProgress(current)
        ? undefined
        : {
            ...current,
            terminal: address,
            state: current.state === "starting" ? "working" : current.state,
          },
    );
    this.orphans.delete(run.id);
  }
}
