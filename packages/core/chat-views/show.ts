/** How a chat reads in the views (§3.1, Chat): its entries, its status line and its line in the list. */
import { resetText } from "../accounts/views.ts";
import type { ChatAuthor, ChatMessage, ChatRunView, ChatStep, ChatView } from "../model/chat.ts";

/** Who an entry is from, as the views name them. */
export const CHAT_NAMES: Readonly<Record<ChatAuthor, string>> = Object.freeze({
  person: "You",
  agent: "Agent",
  engine: "Board",
});

/** Where a note leads: the draft it proposes (§9.1), or the agent's terminal (§7.10). */
export type ChatLink = { label: string; draft: string } | { label: string; run: string };

/** One message as a view draws it. */
export interface ChatEntry {
  seq: number;
  from: ChatAuthor;
  name: string;
  at: string;
  text: string;
  /** Whether the text is markdown: the agent's is; the person's shows as typed, and a note is plain. */
  markdown: boolean;
  /** Whether it still waits for the agent. */
  waits: boolean;
  link: ChatLink | null;
}

/** The mark of a message that waits for the agent. */
export const CHAT_WAITS = "Waiting for the agent";

const AGENT_NOTES: readonly string[] = ["no_reply", "unconfirmed", "blocked"];

/** A chat's messages as its entries, in their order. */
export function chatEntries(
  messages: readonly ChatMessage[],
  chat: Pick<ChatView, "open" | "runs" | "handoff_wait"> | null,
): ChatEntry[] {
  const agent = chat === null ? null : chatAgentRun(chat);
  return messages.map((message) => ({
    seq: message.seq,
    from: message.from,
    name: CHAT_NAMES[message.from],
    at: message.at,
    text: message.text,
    markdown: message.from === "agent",
    waits: message.queued === true,
    link: linkOf(message, agent),
  }));
}

function linkOf({ about, run }: ChatMessage, agent: string | null): ChatLink | null {
  if (about?.kind === "draft") return { label: "Open draft", draft: about.draft };
  // An earlier run's terminal is gone.
  if (about !== undefined && AGENT_NOTES.includes(about.kind) && run !== null && run === agent) {
    return { label: "Go to agent", run };
  }
  return null;
}

/** The run whose terminal **Go to agent** opens (§7.10); `null` while the chat has none. */
export function chatAgentRun(
  chat: Pick<ChatView, "open" | "runs" | "handoff_wait">,
): string | null {
  const run = chat.runs.at(-1);
  if (!chat.open || chat.handoff_wait !== undefined || run === undefined) return null;
  return run.terminal === null ? null : run.id;
}

export type ChatTone = "working" | "waiting" | "blocked" | "failed" | "ended";

/** The line under the messages: what the chat does. */
export interface ChatStatus {
  text: string;
  tone: ChatTone;
  /** The run Go to agent opens next to the line, when the agent asks something there. */
  agent: string | null;
}

/** What a chat that starts waits for. */
const STEPS: Readonly<Record<ChatStep, string>> = {
  clone: "Cloning the project",
  checkout: "Fetching the project's code",
  agent: "Starting the agent",
};

export function chatStatus(chat: ChatView, now: Date): ChatStatus {
  const say = (tone: ChatTone, text: string, agent: string | null = null) => ({
    text,
    tone,
    agent,
  });
  const run = chat.runs.at(-1);
  if (chat.problem !== undefined) {
    const what = `This chat's file can't be used: ${sentence(chat.problem)}`;
    return say(
      "failed",
      chat.open
        ? `${what} Its messages can't be shown. End the chat, which leaves the file as it is, or fix the file.`
        : `${what} Fix or remove the file.`,
      chatAgentRun(chat),
    );
  }
  if (!chat.open) return endedStatus(run);
  if (chat.handoff_wait !== undefined) {
    const { until } = chat.handoff_wait;
    return say(
      "waiting",
      until === null
        ? "The agent's account reached its usage limit. Waiting to go on in a new run."
        : `Waiting for an account until ${resetText(until, now)}.`,
    );
  }
  if (chat.agent === "blocked") {
    return say("blocked", "The agent asks something in its terminal.", chatAgentRun(chat));
  }
  if (chat.step !== undefined && run !== undefined) {
    return say("working", `${STEPS[chat.step]} on ${run.node}…`);
  }
  if (run?.state === "starting") return say("working", "Starting the agent…");
  if (chat.agent === "resting") return say("waiting", "The agent waits for you.");
  return say("working", "The agent is working…");
}

function endedStatus(run: ChatRunView | undefined): ChatStatus {
  if (run?.state === "failed") {
    const why = run.error ? `: ${sentence(run.error)}` : ".";
    return { text: `The agent failed${why}`, tone: "failed", agent: null };
  }
  const text =
    run?.ended === "idle"
      ? "This chat ended: nobody wrote for a while."
      : run?.ended === "person"
        ? "You ended this chat."
        : "This chat has ended.";
  return { text, tone: "ended", agent: null };
}

/** One chat of the project's list. */
export interface ChatLine {
  id: string;
  title: string;
  open: boolean;
  /** `open`, `ended`, `failed`, or `unreadable` for one whose file is invalid. */
  state: string;
}

export function chatLine(chat: ChatView): ChatLine {
  const { id, title, open } = chat;
  const failed = chat.runs.at(-1)?.state === "failed";
  const state =
    chat.problem !== undefined ? "unreadable" : open ? "open" : failed ? "failed" : "ended";
  return { id, title, open, state };
}

/** A text that ends as a sentence does. */
export function sentence(text: string): string {
  const trimmed = text.trim();
  return /[.!?…]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}
