/**
 * The chat service (§9.3): everything about a project's chats but the start
 * of their runs (`chat.ts`). It keeps the person's messages and types them
 * into the agent's terminal once the agent rests, keeps the agent's replies,
 * writes the engine's notes, ends chats (the person's End chat, the idle
 * timeout, a delete), deletes old ones, and removes the worktrees of ended
 * chat runs.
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
  type ChatRunView,
  type ChatView,
  chatIdleSince,
  chatIdleTimeoutMs,
  chatKeepMs,
  chatLastMessageAt,
  chatTitle,
  isResting,
  isRunInProgress,
  NEW_CHAT_TITLE,
  type Project,
  type Run,
  type RunObservation,
  resolveProfile,
  typedMessages,
} from "@herdr-board/core";
import type { NodeRuntime } from "../runtime/types.ts";
import type { StoredChat } from "../store/chats.ts";
import type { Store } from "../store/store.ts";
import { killAgent } from "./actions.ts";
import {
  ChatError,
  type ChatStart,
  chatRuns,
  chatWaits,
  currentChatRun,
  openChatRun,
  requeued,
  unknownChat,
  withMessage,
  withNote,
} from "./chat.ts";
import { removePlanWorktree } from "./checkout.ts";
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
}

export class ChatService {
  private readonly live = new Map<string, Live>();
  /** Per chat: the work under way, or last queued. */
  private readonly turns = new Map<string, Promise<unknown>>();
  /** Runs whose task is being delivered. */
  private readonly delivering = new Set<string>();
  /** Chats being ended: they take no more messages. */
  private readonly ending = new Map<string, number>();
  /** Chats with a tick queued. */
  private readonly ticking = new Set<string>();
  /** Runs whose worktree is being removed, or couldn't be: tried once per engine start. */
  private readonly tidied = new Set<string>();
  private readonly tidying = new Set<Promise<void>>();
  /** The last delivery error reported of each chat. */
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
    // Runs from before have their task: messages may follow at once.
    for (const run of store.runs()) {
      if (run.kind === "chat" && isRunInProgress(run) && !this.delivering.has(run.id)) {
        this.liveOf(run).ready = true;
      }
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

  /** Looks at every chat: notes, messages that wait, idle and old chats, worktrees. */
  tick(): void {
    if (!this.running) return;
    for (const { record } of this.options.store.chats.all()) {
      const { id } = record;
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
   * Ends an open chat (§9.3): its agent is killed, its run `stopped` with
   * why. Throws a `ChatError` `chat_ended` when it isn't open, or a
   * `RunActionError` `node_unavailable` when its agent can't be ended.
   */
  async end(id: string, why: ChatEnd = "person"): Promise<ChatView> {
    const { store } = this.options;
    const chat = this.known(store.chats.get(id), id);
    await this.whileEnding(id, async () => {
      if (!(await this.inTurn(id, () => this.endNow(id, why)))) throw chatEnded(id);
    });
    return this.view(store.chats.get(id) ?? chat);
  }

  /** Deletes a chat with its messages, ending it first if it is open; its drafts stay. */
  async delete(id: string): Promise<void> {
    const { store } = this.options;
    this.known(store.chats.get(id), id);
    await this.whileEnding(id, () =>
      this.inTurn(id, async () => {
        await this.endNow(id, "deleted");
        await store.chats.remove(id);
      }),
    );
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
    void delivered
      .catch(() => {})
      .then(() => {
        this.delivering.delete(run.id);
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

  view(chat: StoredChat): ChatView {
    const { store } = this.options;
    const { record, messages } = chat;
    const runs = chatRuns(store, record.id);
    const current = openChatRun(store, record.id);
    const waits = current !== undefined && chatWaits(store, current);
    const wait = store.accounts?.waiting().find((w) => w.handoff && w.run === current?.id);
    return {
      id: record.id,
      title: record.title,
      project: record.project,
      created: record.created,
      updated: record.updated,
      open: current !== undefined,
      agent: current === undefined || waits ? null : this.agentOf(current),
      runs: runs.map(runView),
      last_seq: messages.at(-1)?.seq ?? 0,
      queued: messages.filter((m) => m.queued).map((m) => m.seq),
      ...(waits ? { handoff_wait: { until: wait?.until ?? null } } : {}),
    };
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
    const chat = store.chats.get(id);
    const waiting = chat?.messages.filter((m) => m.queued) ?? [];
    if (chat === undefined || waiting.length === 0) return;
    const replied = lastReply(chat);
    const { quiet } = live;
    const at = this.now();
    live.quiet = undefined;
    live.sentAt = at.getTime();
    this.setAgent(run, live, "working");
    try {
      await runtime.send(run.terminal, typedMessages(waiting));
    } catch (error) {
      // They stay queued, and the next tick tries again.
      live.quiet = quiet;
      live.sentAt = undefined;
      this.setAgent(run, live, "resting");
      this.reportOnce(id, error);
      return;
    }
    this.reported.delete(id);
    const seqs = waiting.map((m) => m.seq);
    await store.chats.update(id, (current) => ({
      record: {
        ...current.record,
        // An agent can answer before `send` returns.
        ...(lastReply(current) === replied ? { awaiting: { seqs, at: at.toISOString() } } : {}),
      },
      messages: current.messages.map(({ queued, ...m }) =>
        queued && !seqs.includes(m.seq)
          ? { ...m, queued }
          : seqs.includes(m.seq)
            ? { ...m, run: run.id }
            : m,
      ),
    }));
  }

  /** Tells in the chat how its current run ended, once. */
  private async check(id: string): Promise<void> {
    const { store } = this.options;
    const chat = store.chats.get(id);
    const run = currentChatRun(store, id);
    if (chat === undefined || run === undefined || isRunInProgress(run)) return;
    this.live.delete(run.id);
    if (chatWaits(store, run)) {
      if (chat.record.awaiting !== undefined) await store.chats.update(id, requeued);
      return;
    }
    if (chat.record.closed === run.id) return;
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
    await this.check(id);
    const chat = store.chats.get(id);
    if (chat === undefined) return;
    const at = this.now().getTime();
    const run = openChatRun(store, id);
    if (run === undefined) {
      const last = chatLastMessageAt(chat.record, chat.messages);
      if (at - last >= chatKeepMs(store.global)) await store.chats.remove(id);
      return;
    }
    const live = isRunInProgress(run) ? this.liveOf(run) : undefined;
    // Nothing was seen to come of what was typed in: it rests as it did.
    if (live?.sentAt !== undefined && isResting(live.last) && at - live.sentAt >= CHAT_SETTLE_MS) {
      await this.rests(run, live, at);
    }
    const quiet = live === undefined ? Date.parse(run.ended_at ?? run.started_at) : live.quiet;
    const since = chatIdleSince(store.chats.get(id)?.messages ?? [], quiet);
    if (since !== undefined && at - since >= chatIdleTimeoutMs(store.global)) {
      try {
        await this.whileEnding(id, () => this.endNow(id, "idle"));
      } catch (error) {
        // Its node can't be reached: the next tick tries again.
        this.reportOnce(id, error);
      }
      return;
    }
    await this.deliver(id);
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

  /** Removes the worktrees of ended chat runs, in the background; a failure is only logged. */
  private tidy(): void {
    const { store, runtime } = this.options;
    for (const run of store.runs()) {
      if (run.kind !== "chat" || isRunInProgress(run) || run.worktree === null) continue;
      if (run.cleaned_at !== undefined || this.tidied.has(run.id)) continue;
      this.tidied.add(run.id);
      const work = removePlanWorktree(runtime, run.node, run.worktree)
        .then(async () => {
          const at = this.now().toISOString();
          await store.updateRun(run.id, (current) => ({ ...current, cleaned_at: at }));
        })
        .catch((error: unknown) =>
          this.onError(new Error(`run ${run.id}: couldn't remove its worktree: ${String(error)}`)),
        )
        .finally(() => this.tidying.delete(work));
      this.tidying.add(work);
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
        ...(awaiting !== undefined ? { sentAt: Date.parse(awaiting.at) } : {}),
      };
      this.live.set(run.id, live);
    }
    return live;
  }

  private setAgent(run: Run, live: Live, agent: Live["agent"]): void {
    if (live.agent === agent) return;
    live.agent = agent;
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

  private reportOnce(id: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (this.reported.get(id) === message) return;
    this.reported.set(id, message);
    this.onError(new Error(`chat ${id}: ${message}`));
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

/** The `seq` of the chat's last reply. */
function lastReply(chat: StoredChat): number {
  return chat.messages.findLast((m) => m.from === "agent")?.seq ?? 0;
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
