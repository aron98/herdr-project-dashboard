/**
 * Chat runs (§9.3): a project's chat is a run of the `chat` profile, in a
 * worktree of its own detached at the project's base, with the chat's title
 * and history in `.board/chat.md`. The person's messages are typed into its
 * terminal by the chat service (`chats.ts`), and the agent answers with
 * `board chat reply`.
 */
import { relative } from "node:path";
import {
  CHAT_FILE,
  type ChatMessage,
  type ChatNote,
  type ChatRecord,
  type ChatStep,
  chatFile,
  chatMaxOpen,
  chatNoteText,
  grantedPermissions,
  INVALID_CHAT_TITLE,
  isRunInProgress,
  type OpenChat,
  type Project,
  type Run,
  resolveProfile,
  setsEnforced,
} from "@herdr-board/core";
import type { NodeSpec, Topology } from "../nodes/topology.ts";
import { runCommand } from "../sandbox/omac.ts";
import type { ChatProblem, StoredChat } from "../store/chats.ts";
import type { Store } from "../store/store.ts";
import { type AccountRouting, handoffOf, linkHandoff, routingRecord } from "./accounts.ts";
import { chatWorktreePath, prepareDetached } from "./checkout.ts";
import { followedRuns } from "./placement.ts";
import { type Full, placeProjectRun, routeProjectRun, type StartPlanOptions } from "./plan.ts";
import { renderTask } from "./prompts.ts";
import {
  checkSandbox,
  deliver,
  endStart,
  grantBridgeCode,
  launch,
  newCredential,
  newRunId,
  nodeAliases,
  promptPermissions,
  routedEnv,
  runEnv,
  type StartRunOptions,
  type StartRunResult,
  storedCredential,
  whileDue,
} from "./start.ts";

/** The profile chat runs use (§9.3, §12.1). */
export const CHAT_PROFILE = "chat";

/** Why something about a chat was refused; the API turns it into its error. */
export class ChatError extends Error {
  override readonly name = "ChatError";
  constructor(
    /** `chat_open`, `chat_ended` or `invalid_file` (409), `unknown_chat` (404). */
    readonly code: "chat_open" | "chat_ended" | "invalid_file" | "unknown_chat",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export function unknownChat(id: string): ChatError {
  return new ChatError("unknown_chat", `unknown chat: ${id}`, { chat: id });
}

/** A chat whose file can't be used (§5.6): what is wrong with it, and what can be done. */
export function invalidChat(store: Store, id: string, problem: ChatProblem): ChatError {
  const path = `${relative(store.dataDir, store.folder.chats)}/${problem.path}`;
  const open = openChatRun(store, id) !== undefined;
  return new ChatError(
    "invalid_file",
    `${path}: ${problem.message}; fix or remove it${open ? ", or end the chat, which leaves the file as it is" : ""}`,
    { path, chat: id },
  );
}

// ── A chat and its runs ───────────────────────────────────────────────────────

/** A chat's runs, oldest first: the last is its current one. */
export function chatRuns(store: Store, chat: string): Run[] {
  return store.runs().filter((r) => r.chat === chat);
}

/** The run a chat is at; `undefined` before its first. */
export function currentChatRun(store: Store, chat: string): Run | undefined {
  return chatRuns(store, chat).at(-1);
}

/**
 * Whether a chat run that stopped at a usage limit still waits for its
 * hand-off (§7.11): nothing took over, and the chat wasn't ended meanwhile.
 */
export function chatWaits(store: Store, run: Run): boolean {
  return (
    run.state === "stopped" &&
    run.limit !== undefined &&
    run.ended === undefined &&
    currentChatRun(store, run.chat as string)?.id === run.id
  );
}

/** Whether a chat run keeps its chat open (§9.3): it is unfinished, or its hand-off waits. */
export function keepsChatOpen(store: Store, run: Run): boolean {
  return isRunInProgress(run) || chatWaits(store, run);
}

/** The run that keeps a chat open; `undefined` when the chat has ended. */
export function openChatRun(store: Store, chat: string): Run | undefined {
  const run = currentChatRun(store, chat);
  return run !== undefined && keepsChatOpen(store, run) ? run : undefined;
}

/** The runs that keep a chat open, of every project or of one, whatever became of their chats' files. */
export function openChatRuns(store: Store, project?: string): Run[] {
  return store
    .runs()
    .filter(
      (r) =>
        r.kind === "chat" &&
        (project === undefined || r.project === project) &&
        keepsChatOpen(store, r),
    );
}

/** The project's open chat (§9.3), of which there is at most one, by its run. */
function openRunOf(store: Store, project: string): Run | undefined {
  return openChatRuns(store, project)[0];
}

/**
 * Whether a node may have another open chat (§9.3, `[chat] max_open`);
 * otherwise why not, with the chats open there. One whose hand-off waits
 * counts, so its next run always has its place.
 */
function chatRoom(store: Store, topology: Topology, node: string): true | Full {
  const limit = chatMaxOpen(store.global);
  const chats = followedRuns(store, topology)
    .filter((r) => r.kind === "chat" && r.node === node && keepsChatOpen(store, r))
    .map((r): OpenChat => {
      const id = r.chat as string;
      const title = store.chats.get(id)?.record.title ?? INVALID_CHAT_TITLE;
      return { id, title, project: r.project };
    });
  if (chats.length < limit) return true;
  const named = chats.map((c) => `“${c.title}” (${c.id}) in ${c.project}`).join(", ");
  return {
    message: `node ${node}'s limit of ${limit} open chat${limit === 1 ? "" : "s"} is reached: ${named}; end one first`,
    details: { chats },
  };
}

/**
 * The chat runs whose start is under way, per store, and what each waits for:
 * one may still get an agent once it has ended.
 */
const starting = new WeakMap<Store, Map<string, ChatStep>>();

/** What the start of a chat run waits for; `undefined` when none is under way. */
export function startStep(store: Store, run: string): ChatStep | undefined {
  return starting.get(store)?.get(run);
}

/** Whether the start of a chat run is under way, also when the run was ended meanwhile. */
export function isStarting(store: Store, run: string): boolean {
  return starting.get(store)?.has(run) ?? false;
}

// ── Messages ──────────────────────────────────────────────────────────────────

/** A chat with one more message; the `seq` counts on from the last one. */
export function withMessage(
  chat: StoredChat,
  message: Omit<ChatMessage, "seq">,
): Pick<StoredChat, "record" | "messages"> {
  const seq = (chat.messages.at(-1)?.seq ?? 0) + 1;
  return {
    record: { ...chat.record, updated: message.at },
    messages: [...chat.messages, { seq, ...message }],
  };
}

/** A chat with one more note of the engine's. */
export function withNote(
  chat: StoredChat,
  about: ChatNote,
  run: string,
  at: Date,
  detail?: string,
): Pick<StoredChat, "record" | "messages"> {
  const text = chatNoteText(about, detail);
  return withMessage(chat, { at: at.toISOString(), from: "engine", text, run, about });
}

/**
 * A chat whose agent is gone before it answered: the messages it was given
 * and hasn't replied to wait again, so the next run gets them as requests,
 * not as history (§7.11, §9.3).
 */
export function requeued(chat: StoredChat): StoredChat {
  const { awaiting, ...record } = chat.record;
  if (awaiting === undefined) return chat;
  const seqs = new Set(awaiting.seqs);
  return {
    record,
    messages: chat.messages.map((m) =>
      m.from === "person" && seqs.has(m.seq) ? { ...m, run: null, queued: true as const } : m,
    ),
  };
}

/**
 * Whether the chat ended, and tells so, before the hand-off's run `run` was
 * recorded: that run is called off, and the chat has nothing to say of it.
 */
export function endedBefore(chat: StoredChat, run: Run): boolean {
  return run.handed_off_from !== undefined && chat.record.closed === run.handed_off_from;
}

// ── Starting ──────────────────────────────────────────────────────────────────

/** Which chat a run starts for: a new one, or an ended one to go on in. */
export type ChatStart =
  | { create: ChatRecord; messages: readonly ChatMessage[] }
  | { reopen: string };

/**
 * Starts a chat run (§9.3), as a planning run starts (§9.1): placed, held to
 * its node's `[chat] max_open`, routed to an account at the tier `standard`,
 * in a worktree of its own with `.board/chat.md`. It must run in the dispatcher's turn.
 *
 * Throws a {@link ChatError} `chat_open` when the project has an open chat
 * (checked first), or a `PlanError` when it can't start; nothing is recorded
 * then. A failure after the run is recorded fails it with its `error`.
 */
export async function startChatRun(
  options: StartPlanOptions,
  project: Project,
  start: ChatStart,
): Promise<StartRunResult> {
  const { store } = options;
  const open = openRunOf(store, project.slug);
  if (open !== undefined) {
    throw new ChatError("chat_open", `${project.slug} has an open chat: ${open.chat}`, {
      project: project.slug,
      chat: open.chat,
    });
  }
  if ("reopen" in start && store.chats.get(start.reopen) === undefined) {
    throw unknownChat(start.reopen);
  }
  const placed = placeProjectRun(options, project, "chat", CHAT_PROFILE, (node) =>
    chatRoom(store, options.topology, node),
  );
  const resolved = resolveProfile(CHAT_PROFILE, store.global, project);
  const routing = routeProjectRun(options, project, "chat", resolved);
  if ("create" in start) await store.chats.create(start.create, start.messages);
  return run(options, project, {
    chat: "create" in start ? start.create.id : start.reopen,
    profile: CHAT_PROFILE,
    routing,
    ...placed,
  });
}

/**
 * Hands a chat off after a usage limit (§7.11): a new run on the same node
 * goes on in the chat, which gets a note. It keeps the chat's place.
 */
export function handOffChatRun(
  options: StartRunOptions,
  project: Project,
  handoff: { from: Run; node: NodeSpec; routing?: AccountRouting },
): Promise<StartRunResult> {
  const { from, node, routing } = handoff;
  return run(options, project, {
    chat: from.chat as string,
    profile: from.profile,
    node,
    chosen: node.name,
    routing,
    from,
  });
}

/** Records that a run's task was typed in; one whose delivery failed has ended, and keeps `task_due`. */
async function taskDone(store: Store, id: string): Promise<void> {
  if (store.run(id)?.task_due === undefined) return;
  await store.updateRun(id, ({ task_due: _, ...current }) =>
    current.ended_at === null ? current : undefined,
  );
}

async function run(
  base: StartRunOptions,
  project: Project,
  start: {
    chat: string;
    profile: string;
    node: NodeSpec;
    /** The node as it was chosen, maybe by its label. */
    chosen: string;
    routing: AccountRouting | undefined;
    from?: Run;
  },
): Promise<StartRunResult> {
  const { store, runtime, topology, now } = base;
  const { node, routing, from } = start;
  const resolved = resolveProfile(start.profile, store.global, project);
  const credential = newCredential(resolved?.sandbox);
  const sandbox = resolved?.sandbox;
  let run: Run = await store.writeRun(
    {
      id: newRunId(store),
      kind: "chat",
      project: project.slug,
      ticket: null,
      chat: start.chat,
      profile: start.profile,
      node: node.name,
      terminal: null,
      worktree: null,
      branch: null,
      state: "starting",
      ...routingRecord(routing),
      ...(from !== undefined ? { handed_off_from: from.id } : {}),
      started_at: now().toISOString(),
      ended_at: null,
      // A chat reads, whatever its project pre-approves (§7.12).
      permissions: grantedPermissions("chat", undefined, project, setsEnforced(sandbox)),
    },
    storedCredential(credential),
  );
  if (from !== undefined) {
    await linkHandoff(store, from, run);
    await store.chats.update(start.chat, (chat) =>
      endedBefore(chat, run)
        ? undefined
        : withNote(
            requeued(chat),
            { kind: "handed_off", from: from.id },
            run.id,
            now(),
            routing?.routed.account,
          ),
    );
  }
  const options: StartRunOptions = {
    ...base,
    // The person may end the chat while it starts.
    dropped: (started) =>
      store.run(started.id)?.ended !== undefined ? "the chat was ended" : base.dropped?.(started),
  };
  const due = <T>(step: Promise<T>) => whileDue(options, run, step);
  const under = starting.get(store) ?? new Map<string, ChatStep>();
  starting.set(store, under.set(run.id, "checkout"));
  const waitsFor = (step: ChatStep) => {
    under.set(run.id, step);
    store.changes.record({ kind: "chat", project: project.slug, id: start.chat });
  };
  try {
    const engineUrl =
      typeof options.engineUrl === "function" ? options.engineUrl(node) : options.engineUrl;
    const profile = routing?.profile ?? resolved;
    if (!profile) throw new Error(`no agent profile named ${start.profile}`);
    const task = await due(
      renderTask(
        profile,
        {
          kind: "chat",
          ticket: null,
          project: { name: project.name },
          ...(from !== undefined ? { handoff: handoffOf(from) } : {}),
          ...promptPermissions(store, run),
        },
        options.configDir,
      ),
    );
    await due(checkSandbox(runtime, profile, node.name));
    const chat = store.chats.get(start.chat);
    if (chat === undefined) throw unknownChat(start.chat);
    const checkout = await prepareDetached(runtime, {
      node: node.name,
      aliases: nodeAliases(topology, node, start.chosen),
      project,
      worktree: chatWorktreePath(store.global?.worktree_root, project.slug, run.id),
      file: { path: CHAT_FILE, text: chatFile(chat.record.title, project, chat.messages) },
      onStep: waitsFor,
    });
    // The change of the run tells of it.
    under.set(run.id, "agent");
    run = await store.updateRun(run.id, (current) => ({
      ...current,
      worktree: checkout.worktree,
      ...(profile.task === "send" ? { task_due: true as const } : {}),
    }));
    await due(grantBridgeCode(store, run, credential, now()));
    run = await launch(options, run, node.name, runCommand(profile, task, checkout.worktree), {
      cwd: checkout.worktree,
      env: routedEnv(runtime, node.name, routing, runEnv(run, credential, engineUrl, node)),
    });
    const delivered = deliver(options, run, profile, task, run.terminal as string).then(() =>
      taskDone(store, run.id),
    );
    return { started: true, run, delivered };
  } catch (error) {
    return await endStart(options, run, error);
  } finally {
    under.delete(run.id);
  }
}
