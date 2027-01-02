/**
 * The chat service (§9.3): everything about a project's chats but the start
 * of their runs (`chat.ts`). It keeps the person's messages and types them
 * into the agent's terminal once the agent rests, keeps the agent's replies,
 * writes the engine's notes, ends chats (the person's End chat, the idle
 * timeout, a delete), deletes old ones, and removes the worktrees of ended
 * chat runs, after any agent left in one.
 *
 * An open chat is known by its run, not by its files, which the person may
 * break, replace or remove at any time (§5.6): each run that keeps a chat
 * open can be ended, and is looked at for the idle timeout, without them. A
 * chat whose files are gone is ended as a deleted one.
 *
 * What an agent does comes from the run tracker ({@link ChatService.observe}).
 * Work on one chat takes turns, so a message can't be typed twice, nor into a
 * chat that is being ended. A resting agent, and since when, is known in
 * memory only: after an engine restart, reconciliation tells it again (§7.8).
 */
import { randomBytes } from "node:crypto";
import {
  type ChatAgent,
  type ChatEnd,
  type ChatMessage,
  type ChatRunView,
  type ChatStep,
  type ChatView,
  chatIdleSince,
  chatIdleTimeoutMs,
  chatKeepMs,
  chatLastMessageAt,
  chatTitle,
  INVALID_CHAT_TITLE,
  isResting,
  isRunInProgress,
  NEW_CHAT_TITLE,
  type Project,
  type Run,
  type RunObservation,
  resolveProfile,
  typedMessages,
} from "@herdr-board/core";
import { RUN_LABEL } from "../nodes/service.ts";
import { mayHaveHappened, type NodeRuntime, RuntimeError } from "../runtime/types.ts";
import type { ChatProblem, StoredChat } from "../store/chats.ts";
import type { Store } from "../store/store.ts";
import { killAgent, RunActionError } from "./actions.ts";
import {
  ChatError,
  type ChatStart,
  chatRuns,
  chatWaits,
  currentChatRun,
  endedBefore,
  invalidChat,
  isStarting,
  openChatRun,
  openChatRuns,
  requeued,
  startStep,
  unknownChat,
  withMessage,
  withNote,
} from "./chat.ts";
import { CheckoutError, removePlanWorktree } from "./checkout.ts";
import type { StartRunResult } from "./start.ts";

/** How often idle and old chats are looked for, and failed deliveries tried again. */
export const CHAT_TICK_MS = 10_000;
/**
 * How long after a message was typed an agent that still rests is taken not
 * to have picked it up: until then its `idle` may be from before.
 */
export const CHAT_SETTLE_MS = 30_000;

export interface ChatServiceOptions {
  store: Store;
  runtime: NodeRuntime;
  /** Starts chat runs in the dispatcher's turn. */
  starter: { chat(project: Project, start: ChatStart): Promise<StartRunResult> };
  now?: () => Date;
  /** Errors nobody waits for. Logs to stderr by default. */
  onError?: (error: unknown) => void;
  /** Milliseconds between ticks; {@link CHAT_TICK_MS} by default. */
  intervalMs?: number;
}

/** What is known of the agent of an unfinished chat run. */
interface Live {
  agent: Exclude<ChatAgent, null>;
  /** The last status word it reported. */
  last?: string | undefined;
  /** Since when it rests or is blocked, in ms. */
  quiet?: number | undefined;
  /** When something was typed in for it, until it is seen at work on it; in ms. */
  sentAt?: number | undefined;
  /** Whether it was ever seen at work. */
  worked: boolean;
  /** Whether it has its task, so messages may follow. */
  ready: boolean;
  /** Whether it reported or answered, which it may do before its start returns. */
  heard?: true;
}

export class ChatService {
  private readonly live = new Map<string, Live>();
  /** Per chat: the work under way, or last queued. */
  private readonly turns = new Map<string, Promise<unknown>>();
  /** Runs whose task is being delivered. */
  private readonly delivering = new Set<string>();
  /** Runs this engine started whose agent hasn't reported anything yet. */
  private readonly booting = new Set<string>();
  /** Chats being ended: they take no more messages. */
  private readonly ending = new Map<string, number>();
  /** Chats with a tick queued. */
  private readonly ticking = new Set<string>();
  /**
   * Runs whose worktree is being removed, or couldn't be: tried once per
   * engine start, unless their node couldn't be reached.
   */
  private readonly tidied = new Set<string>();
  private readonly tidying = new Set<Promise<void>>();
  /** The last error reported of each chat, or run whose worktree stays. */
  private readonly reported = new Map<string, string>();
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe: (() => void) | undefined;
  private running = false;
  private readonly now: () => Date;
  private readonly onError: (error: unknown) => void;

  constructor(private readonly options: ChatServiceOptions) {
    this.now = options.now ?? (() => new Date());
    this.onError = options.onError ?? ((error) => console.error("chats:", error));
  }

  // ── As a part of the engine ─────────────────────────────────────────────────

  /** Starts delivering and ending; the tracker has reconciled the runs by then. */
  start(): void {
    const { store } = this.options;
    this.running = true;
    for (const run of store.runs()) {
      if (run.kind !== "chat" || !isRunInProgress(run)) continue;
      // This engine is starting it, or typing its task in.
      if (this.delivering.has(run.id) || isStarting(store, run.id)) continue;
      // One from before has its task, so messages may follow at once, unless it says otherwise.
      if (run.task_due) this.background(run.chat as string, () => this.failUntasked(run.id));
      else this.liveOf(run).ready = true;
    }
    this.unsubscribe?.();
    this.unsubscribe = store.changes.subscribe((change) => {
      if (change.kind !== "chat") return;
      this.background(change.id, () => this.check(change.id));
      this.tidy();
    });
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = setInterval(() => this.tick(), this.options.intervalMs ?? CHAT_TICK_MS);
    this.timer.unref?.();
    this.tick();
  }

  /** Stops; resolves once the work under way is done. */
  async stop(): Promise<void> {
    this.running = false;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    await this.idle();
  }

  /** Resolves once everything queued so far is done. */
  async idle(): Promise<void> {
    while (this.turns.size > 0 || this.tidying.size > 0) {
      await Promise.allSettled([...this.turns.values(), ...this.tidying]);
    }
  }

  /**
   * Looks at every chat, and at every run that keeps one open whatever
   * became of its files: notes, messages that wait, idle and old chats, worktrees.
   */
  tick(): void {
    if (!this.running) return;
    const { store } = this.options;
    const open = openChatRuns(store).map((run) => run.chat as string);
    for (const id of new Set([...store.chats.ids(), ...open])) {
      if (this.ticking.has(id)) continue;
      this.ticking.add(id);
      this.background(id, async () => {
        this.ticking.delete(id);
        await this.tend(id);
      });
    }
    this.tidy();
  }

  // ── The person's actions ────────────────────────────────────────────────────

  /**
   * Opens a chat (§9.3), with its first message if there is one. Resolves
   * once its run started, or failed to: the chat tells of that. Throws a
   * `ChatError` or `PlanError` when it is refused.
   */
  async open(project: Project, text?: string): Promise<ChatView> {
    const { store, starter } = this.options;
    await this.endGone(project.slug);
    const at = this.now().toISOString();
    const id = this.newId();
    await starter.chat(project, {
      create: {
        id,
        project: project.slug,
        title: text === undefined ? NEW_CHAT_TITLE : chatTitle(text),
        created: at,
        updated: at,
      },
      messages:
        text === undefined ? [] : [{ seq: 1, at, from: "person", text, run: null, queued: true }],
    });
    await this.inTurn(id, () => this.check(id));
    return this.view(this.known(store.chats.get(id), id));
  }

  /** Goes on in an ended chat, in a new run (§9.3). Throws as {@link open} does. */
  async reopen(id: string): Promise<ChatView> {
    const { store, starter } = this.options;
    const chat = this.known(store.chats.get(id), id);
    const project = store.project(chat.record.project);
    if (project === undefined) throw unknownChat(id);
    await this.endGone(project.slug);
    // What ended it is noted before the new run is its current one.
    await this.inTurn(id, () => this.check(id));
    await starter.chat(project, { reopen: id });
    await this.inTurn(id, () => this.check(id));
    return this.view(this.known(store.chats.get(id), id));
  }

  /** Keeps a message of the person's (§9.3); it is typed in once the agent rests. */
  async send(id: string, text: string): Promise<StoredChat> {
    const { store } = this.options;
    this.known(store.chats.get(id), id);
    const at = this.now().toISOString();
    const chat = await store.chats.update(id, (current) => {
      if (this.ending.has(id) || openChatRun(store, id) === undefined) throw chatEnded(id);
      const next = withMessage(current, { at, from: "person", text, run: null, queued: true });
      // The first message names the chat, unless the person did.
      const first = !current.record.named && !current.messages.some((m) => m.from === "person");
      return first ? { ...next, record: { ...next.record, title: chatTitle(text) } } : next;
    });
    this.background(id, () => this.deliver(id));
    return this.known(chat, id);
  }

  /** Renames a chat; its first message then no longer does. */
  async rename(id: string, title: string): Promise<ChatView> {
    const at = this.now().toISOString();
    const chat = await this.options.store.chats.update(id, ({ record }) => ({
      record: { ...record, title, named: true, updated: at },
    }));
    return this.view(this.known(chat, id));
  }

  /**
   * Ends an open chat (§9.3), also one whose files are invalid or gone: its
   * agent is killed, its run `stopped` with why. Throws a `ChatError` `chat_ended` when it isn't open, or a
   * `RunActionError` `node_unavailable` when its agent can't be ended.
   */
  async end(id: string, why: ChatEnd = "person"): Promise<ChatView> {
    const { store } = this.options;
    await store.chats.look(id);
    if (openChatRun(store, id) === undefined) {
      const problem = store.chats.problemOf(id);
      if (problem !== undefined) throw invalidChat(store, id, problem);
      this.known(store.chats.get(id), id);
    }
    await this.whileEnding(id, async () => {
      if (!(await this.inTurn(id, () => this.endNow(id, why)))) throw chatEnded(id);
    });
    const chat = store.chats.get(id);
    return chat !== undefined ? this.view(chat) : this.viewOfRuns(id, store.chats.problemOf(id));
  }

  /**
   * Deletes a chat with its messages, ending it first if it is open; its
   * drafts stay. One whose file is invalid is refused and goes on: the file
   * is the person's to fix or remove.
   */
  async delete(id: string): Promise<void> {
    const { store } = this.options;
    const { chat, problem } = await store.chats.look(id);
    if (problem !== undefined) throw invalidChat(store, id, problem);
    if (openChatRun(store, id) === undefined) this.known(chat, id);
    await this.whileEnding(id, () =>
      this.inTurn(id, async () => {
        await this.endNow(id, "deleted");
        const left = await store.chats.remove(id);
        if (left !== undefined) throw invalidChat(store, id, left);
      }),
    );
  }

  /** Ends the project's open chat if the person removed its files, so it is in no other's way. */
  private async endGone(project: string): Promise<void> {
    const { store } = this.options;
    for (const run of openChatRuns(store, project)) {
      const id = run.chat as string;
      const { chat, problem } = await store.chats.look(id);
      if (chat !== undefined || problem !== undefined) continue;
      await this.whileEnding(id, () => this.inTurn(id, () => this.endNow(id, "deleted")));
    }
  }

  // ── The agent's ─────────────────────────────────────────────────────────────

  /** Keeps a reply of the chat's current run (§9.3). Throws `chat_ended` for any other run. */
  async reply(run: Run, text: string): Promise<StoredChat> {
    const { store } = this.options;
    const id = run.chat as string;
    const at = this.now().toISOString();
    const chat = await store.chats.update(id, (current) => {
      if (openChatRun(store, id)?.id !== run.id) throw chatEnded(id);
      const { record, messages } = withMessage(current, { at, from: "agent", text, run: run.id });
      const { awaiting: _, ...answered } = record;
      return { record: answered, messages };
    });
    this.booted(run);
    return this.known(chat, id);
  }

  /** Notes a draft the chat's run submitted (§9.3). */
  async drafted(run: Run, draft: { id: string; title: string }): Promise<void> {
    await this.options.store.chats.update(run.chat as string, (chat) =>
      withNote(chat, { kind: "draft", draft: draft.id }, run.id, this.now(), draft.title),
    );
  }

  /** A chat run started: messages may follow once its task is `delivered`. */
  started(run: Run, delivered: Promise<void>): void {
    const id = run.chat as string;
    this.delivering.add(run.id);
    if (!this.live.get(run.id)?.heard) this.booting.add(run.id);
    void delivered
      .catch(() => {})
      .then(() => {
        this.delivering.delete(run.id);
        // An agent that reported before it had its task no longer starts.
        if (!this.booting.has(run.id)) this.changed(run);
        this.background(id, async () => {
          const { store } = this.options;
          const current = store.run(run.id);
          if (current === undefined || !isRunInProgress(current)) return;
          const live = this.liveOf(current);
          live.ready = true;
          const profile = resolveProfile(run.profile, store.global, store.project(run.project));
          // The task was typed in just now: the agent's `idle` is from before it.
          if (profile?.task === "send" && !live.worked) {
            live.sentAt = this.now().getTime();
            this.setAgent(current, live, "working");
          }
          await this.deliver(id);
        });
      });
  }

  /** What the tracker saw of a chat run's agent (§7.8), in order. */
  observe(run: Run, observation: RunObservation): void {
    const at = this.now().getTime();
    this.background(run.chat as string, () => this.apply(run.id, observation, at));
  }

  // ── As the views see it ─────────────────────────────────────────────────────

  /**
   * A project's chats, newest first: those that can be read, and an open one
   * whose file is invalid, so it can be found and ended.
   */
  async list(project: string): Promise<ChatView[]> {
    const { store } = this.options;
    const open = openChatRuns(store, project).map((run) => run.chat as string);
    const known = store.chats.list(project).map(({ record }) => record.id);
    for (const id of new Set([...known, ...open])) await store.chats.look(id);
    const invalid = open.flatMap((id) => {
      const problem = store.chats.problemOf(id);
      return problem === undefined ? [] : [this.viewOfRuns(id, problem)];
    });
    return [...invalid, ...store.chats.list(project).map((chat) => this.view(chat))];
  }

  /** What is known of a chat whose files can't be used, from its runs. */
  private viewOfRuns(id: string, problem: ChatProblem | undefined): ChatView {
    const runs = chatRuns(this.options.store, id);
    const [first, last] = [runs[0], runs.at(-1)];
    if (first === undefined || last === undefined) throw unknownChat(id);
    const record = {
      id,
      project: first.project,
      title: INVALID_CHAT_TITLE,
      created: first.started_at,
      updated: last.ended_at ?? last.started_at,
    };
    return {
      ...this.view({ record, messages: [] }),
      problem: problem ? `${problem.path}: ${problem.message}` : "its files are gone",
    };
  }

  view(chat: StoredChat): ChatView {
    const { store } = this.options;
    const { record, messages } = chat;
    const runs = chatRuns(store, record.id);
    const current = openChatRun(store, record.id);
    const waits = current !== undefined && chatWaits(store, current);
    const step = current === undefined || waits ? undefined : this.stepOf(current);
    const wait = store.accounts?.waiting().find((w) => w.handoff && w.run === current?.id);
    return {
      id: record.id,
      title: record.title,
      project: record.project,
      created: record.created,
      updated: record.updated,
      open: current !== undefined,
      agent: current === undefined || waits ? null : this.agentOf(current),
      ...(step !== undefined ? { step } : {}),
      runs: runs.map(runView),
      last_seq: messages.at(-1)?.seq ?? 0,
      queued: messages.filter((m) => m.queued).map((m) => m.seq),
      ...(waits ? { handoff_wait: { until: wait?.until ?? null } } : {}),
    };
  }

  /** What an unfinished run's start waits for (§9.3), until its agent reported and has its task. */
  private stepOf(run: Run): ChatStep | undefined {
    const step = startStep(this.options.store, run.id);
    if (step !== undefined) return step;
    return this.booting.has(run.id) || this.delivering.has(run.id) ? "agent" : undefined;
  }

  /** The agent reported or answered: it has started. */
  private booted(run: Run): void {
    this.liveOf(run).heard = true;
    if (this.booting.delete(run.id)) this.changed(run);
  }

  private agentOf(run: Run): ChatAgent {
    if (run.state === "blocked") return "blocked";
    return this.live.get(run.id)?.agent === "resting" ? "resting" : "working";
  }

  // ── In the chat's turn ──────────────────────────────────────────────────────

  private async apply(id: string, observation: RunObservation, at: number): Promise<void> {
    const run = this.options.store.run(id);
    if (run === undefined || !isRunInProgress(run)) return;
    if (!("state" in observation) || observation.state === null) return;
    const { state } = observation;
    const live = this.liveOf(run);
    live.last = state;
    this.booted(run);
    if (state === "working") {
      live.worked = true;
      live.sentAt = undefined;
      live.quiet = undefined;
      this.setAgent(run, live, "working");
    } else if (state === "blocked") {
      const was = live.agent;
      live.sentAt = undefined;
      live.quiet ??= at;
      this.setAgent(run, live, "blocked");
      if (was !== "blocked") await this.noteBlocked(run);
    } else if (isResting(state)) {
      // Not of the message just typed in: its turn hasn't begun.
      if (live.sentAt !== undefined && at - live.sentAt < CHAT_SETTLE_MS) return;
      await this.rests(run, live, at);
    }
  }

  /** The agent came to rest: its turn is over, and the messages that wait are next. */
  private async rests(run: Run, live: Live, at: number): Promise<void> {
    const { store } = this.options;
    const id = run.chat as string;
    live.sentAt = undefined;
    live.quiet ??= at;
    this.setAgent(run, live, "resting");
    if (store.chats.get(id)?.record.awaiting !== undefined) {
      await store.chats.update(id, (chat) => {
        const { awaiting, ...record } = chat.record;
        if (awaiting === undefined) return undefined;
        return withNote({ ...chat, record }, { kind: "no_reply" }, run.id, this.now());
      });
    }
    await this.deliver(id);
  }

  private async noteBlocked(run: Run): Promise<void> {
    await this.options.store.chats.update(run.chat as string, (chat) => {
      // Found blocked again after an engine restart: it says so already.
      const last = chat.messages.at(-1);
      if (last?.about?.kind === "blocked" && last.run === run.id) return undefined;
      return withNote(chat, { kind: "blocked" }, run.id, this.now());
    });
  }

  /** Types the messages that wait into the agent's terminal, together, if it rests. */
  private async deliver(id: string): Promise<void> {
    const { store, runtime } = this.options;
    if (!this.running || this.ending.has(id)) return;
    const run = currentChatRun(store, id);
    if (run === undefined || run.state !== "working" || run.terminal === null) return;
    const live = this.liveOf(run);
    if (!live.ready || live.agent !== "resting") return;
    if (!store.chats.get(id)?.messages.some((m) => m.queued)) return;
    // Nothing is written nor told while the terminal can't be reached; the next tick looks again.
    try {
      await runtime.read(run.terminal);
    } catch (error) {
      this.reportOnce(id, error);
      return;
    }
    if (!this.running || this.ending.has(id)) return;
    const at = this.now();
    let waiting: ChatMessage[] = [];
    // Kept as given before they are typed in, so nothing that happens then (no
    // answer, the engine stopping, a broken file) has them typed in twice.
    await store.chats.update(id, (current) => {
      waiting = current.messages.filter((m) => m.queued);
      if (waiting.length === 0) return undefined;
      const seqs = waiting.map((m) => m.seq);
      return {
        record: { ...current.record, awaiting: { seqs, at: at.toISOString() } },
        messages: current.messages.map(({ queued, ...m }) => (queued ? { ...m, run: run.id } : m)),
      };
    });
    if (waiting.length === 0) return;
    const { quiet } = live;
    live.quiet = undefined;
    live.sentAt = at.getTime();
    this.setAgent(run, live, "working");
    const still = (chat: StoredChat) => chat.record.awaiting?.at === at.toISOString();
    try {
      await runtime.send(run.terminal, typedMessages(waiting));
      this.reported.delete(id);
    } catch (error) {
      this.reportOnce(id, error);
      if (mayHaveHappened(error)) {
        // They may be in the terminal: the person is told, unless the agent answered.
        const why = error instanceof Error ? error.message : String(error);
        await store.chats.update(id, (chat) =>
          still(chat)
            ? withNote(chat, { kind: "unconfirmed" }, run.id, this.now(), why)
            : undefined,
        );
        return;
      }
      // They weren't typed in: they wait again, and the next tick tries again.
      await store.chats.update(id, (chat) => (still(chat) ? requeued(chat) : undefined));
      live.quiet = quiet;
      live.sentAt = undefined;
      this.setAgent(run, live, "resting");
    }
  }

  /**
   * Fails a run the engine before left without its task: its agent wouldn't
   * know what the messages are. They wait for the next run, and
   * {@link tidy} kills the agent.
   */
  private async failUntasked(id: string): Promise<void> {
    const run = await this.options.store.updateRun(id, (current) =>
      isRunInProgress(current)
        ? {
            ...current,
            state: "failed",
            ended_at: this.now().toISOString(),
            error: "the engine stopped while the agent's task was still to be typed in",
          }
        : undefined,
    );
    await this.check(run.chat as string);
  }

  /** Tells in the chat how its current run ended, once. */
  private async check(id: string): Promise<void> {
    const { store } = this.options;
    const chat = store.chats.get(id);
    const run = currentChatRun(store, id);
    if (run === undefined || isRunInProgress(run)) return;
    this.live.delete(run.id);
    this.booting.delete(run.id);
    if (chat === undefined) return;
    if (chatWaits(store, run)) {
      if (chat.record.awaiting !== undefined) await store.chats.update(id, requeued);
      return;
    }
    if (chat.record.closed === run.id || endedBefore(chat, run)) return;
    await store.chats.update(id, (current) => {
      if (current.record.closed === run.id) return undefined;
      const { record, messages } =
        run.ended !== undefined
          ? withNote(current, { kind: "ended", ended: run.ended }, run.id, this.now())
          : // What it didn't answer waits for the next run.
            withNote(requeued(current), { kind: "failed" }, run.id, this.now(), run.error);
      const { awaiting: _, ...rest } = record;
      return { record: { ...rest, closed: run.id }, messages };
    });
  }

  /** One look at a chat, every tick. */
  private async tend(id: string): Promise<void> {
    const { store } = this.options;
    if (!this.running) return;
    const { chat, problem } = await store.chats.look(id);
    await this.check(id);
    const at = this.now().getTime();
    const run = openChatRun(store, id);
    if (run === undefined) {
      if (chat === undefined) return;
      const last = chatLastMessageAt(chat.record, chat.messages);
      if (at - last >= chatKeepMs(store.global)) await store.chats.remove(id);
      return;
    }
    // The person removed its files: it is deleted.
    if (chat === undefined && problem === undefined) return this.endLater(id, "deleted");
    const live = isRunInProgress(run) ? this.liveOf(run) : undefined;
    // Nothing was seen to come of what was typed in: it rests as it did.
    if (live?.sentAt !== undefined && isResting(live.last) && at - live.sentAt >= CHAT_SETTLE_MS) {
      await this.rests(run, live, live.sentAt + CHAT_SETTLE_MS);
    }
    const quiet = live === undefined ? Date.parse(run.ended_at ?? run.started_at) : live.quiet;
    // Without a file it can use, what is known is since when the agent rests.
    const since = chatIdleSince(store.chats.get(id)?.messages ?? [], quiet, at);
    if (since !== undefined && at - since >= chatIdleTimeoutMs(store.global)) {
      return this.endLater(id, "idle");
    }
    await this.deliver(id);
  }

  /** Ends a chat for the engine, in its turn; while its node can't be reached, the next tick tries again. */
  private async endLater(id: string, why: ChatEnd): Promise<void> {
    try {
      await this.whileEnding(id, () => this.endNow(id, why));
    } catch (error) {
      this.reportOnce(id, error);
    }
  }

  /** Ends what keeps the chat open, and notes it; resolves with whether something did. */
  private async endNow(id: string, why: ChatEnd): Promise<boolean> {
    const { store, runtime } = this.options;
    let ended = false;
    // A hand-off may start, or a start get its terminal, just before: look again.
    for (;;) {
      const run = openChatRun(store, id);
      if (run === undefined) break;
      if (isRunInProgress(run) && run.terminal !== null) await killAgent(runtime, run);
      const after = await store.updateRun(run.id, (current) =>
        this.ended(current, run.terminal !== null, why),
      );
      ended ||= after.ended !== undefined;
    }
    await this.check(id);
    return ended;
  }

  /** `run` as ended by the engine; `undefined` when it changed so that it must be looked at again. */
  private ended(run: Run, killed: boolean, why: ChatEnd): Run | undefined {
    const at = run.ended_at ?? this.now().toISOString();
    // The hand-off that waits is dropped.
    if (run.state === "stopped") return { ...run, ended: why };
    if (killed) {
      // The tracker may have seen the kill first and failed the run.
      if (!isRunInProgress(run) && run.state !== "failed") return undefined;
      const { error: _, ...rest } = run;
      return { ...rest, state: "stopped", ended: why, ended_at: at };
    }
    if (!isRunInProgress(run) || run.terminal !== null) return undefined;
    // Still starting: its start sees it and starts no agent, or kills it.
    return { ...run, state: "cancelled", dropped: true, ended: why, ended_at: at };
  }

  // ── Worktrees ───────────────────────────────────────────────────────────────

  /**
   * Removes the worktrees of ended chat runs, in the background, once no
   * agent is left in them; a failure is only logged. While the node can't
   * be reached, every tick tries again.
   */
  private tidy(): void {
    const { store, runtime } = this.options;
    for (const run of store.runs()) {
      if (run.kind !== "chat" || isRunInProgress(run) || run.worktree === null) continue;
      if (run.cleaned_at !== undefined || this.tidied.has(run.id)) continue;
      // Its agent may still come.
      if (isStarting(store, run.id)) continue;
      this.tidied.add(run.id);
      const { worktree } = run;
      const work = this.killLeft(run)
        .then(() => removePlanWorktree(runtime, run.node, worktree))
        .then(async () => {
          const at = this.now().toISOString();
          await store.updateRun(run.id, (current) => ({ ...current, cleaned_at: at }));
        })
        .catch((error: unknown) => {
          if (isUnreachable(error)) this.tidied.delete(run.id);
          this.reportOnce(run.id, error, `run ${run.id}: couldn't remove its worktree`);
        })
        .finally(() => this.tidying.delete(work));
      this.tidying.add(work);
    }
  }

  /**
   * Kills an agent an ended run still has: one whose task couldn't be
   * delivered (§7.6), or that couldn't be killed as its start was called
   * off. It is found by its label, since the run may not have its terminal,
   * and an address may be another's by now.
   */
  private async killLeft(run: Run): Promise<void> {
    const { runtime } = this.options;
    for (const terminal of await runtime.list(run.node, { [RUN_LABEL]: run.id })) {
      if (terminal.state !== "live") continue;
      await killAgent(runtime, { ...run, terminal: terminal.address });
    }
  }

  // ── Small things ────────────────────────────────────────────────────────────

  private liveOf(run: Run): Live {
    let live = this.live.get(run.id);
    if (live === undefined) {
      // After an engine restart: what was typed in just before it may not have begun.
      const awaiting = this.options.store.chats.get(run.chat as string)?.record.awaiting;
      live = {
        agent: "working",
        worked: false,
        ready: false,
        ...(awaiting !== undefined
          ? { sentAt: Math.min(Date.parse(awaiting.at), this.now().getTime()) }
          : {}),
      };
      this.live.set(run.id, live);
    }
    return live;
  }

  private setAgent(run: Run, live: Live, agent: Live["agent"]): void {
    if (live.agent === agent) return;
    live.agent = agent;
    this.changed(run);
  }

  private changed(run: Run): void {
    this.options.store.changes.record({
      kind: "chat",
      project: run.project,
      id: run.chat as string,
    });
  }

  private known(chat: StoredChat | undefined, id: string): StoredChat {
    if (chat === undefined) throw unknownChat(id);
    return chat;
  }

  private newId(): string {
    for (;;) {
      const id = `c_${randomBytes(6).toString("hex")}`;
      if (!this.options.store.chats.has(id)) return id;
    }
  }

  private async whileEnding<T>(id: string, work: () => Promise<T>): Promise<T> {
    this.ending.set(id, (this.ending.get(id) ?? 0) + 1);
    try {
      return await work();
    } finally {
      const left = (this.ending.get(id) ?? 1) - 1;
      if (left > 0) this.ending.set(id, left);
      else this.ending.delete(id);
    }
  }

  private reportOnce(id: string, error: unknown, what = `chat ${id}`): void {
    const message = error instanceof Error ? error.message : String(error);
    if (this.reported.get(id) === message) return;
    this.reported.set(id, message);
    this.onError(new Error(`${what}: ${message}`));
  }

  private background(id: string, work: () => Promise<void>): void {
    this.inTurn(id, work).catch(this.onError);
  }

  private inTurn<T>(id: string, work: () => Promise<T>): Promise<T> {
    const result = (this.turns.get(id) ?? Promise.resolve()).catch(() => {}).then(work);
    const done = result.catch(() => {});
    this.turns.set(id, done);
    void done.then(() => {
      if (this.turns.get(id) === done) this.turns.delete(id);
    });
    return result;
  }
}

/** Whether something failed because its node couldn't be reached, so it may work later. */
function isUnreachable(error: unknown): boolean {
  if (error instanceof CheckoutError) return error.unreachable;
  if (error instanceof RuntimeError) return error.kind !== "unknown_node";
  return error instanceof RunActionError && error.code === "node_unavailable";
}

function chatEnded(id: string): ChatError {
  return new ChatError("chat_ended", `the chat ${id} has ended; reopen it first`, { chat: id });
}

function runView(run: Run): ChatRunView {
  const { id, state, node, terminal, started_at, ended_at } = run;
  const { account, model, ended, error, limit } = run;
  return {
    id,
    state,
    node,
    terminal,
    started_at,
    ended_at,
    ...(account !== undefined ? { account } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(ended !== undefined ? { ended } : {}),
    ...(error !== undefined ? { error } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}
