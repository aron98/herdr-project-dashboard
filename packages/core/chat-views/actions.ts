/**
 * The person's actions on a project's chats (§3.1, §9.3): which a chat
 * offers, the request of each, the question some ask first, and what came of
 * it. A request is made when the person acts or is asked, for the chat they
 * see then; a question carries the request it is about, so a yes does that
 * and nothing else, whatever the view shows by then.
 */
import { resetText } from "../accounts/views.ts";
import type { ChatView, OpenChat } from "../model/chat.ts";
import { CHAT_MESSAGE_MAX, CHAT_TITLE_MAX } from "../model/chat-limits.ts";
import { codeOf, detailsOf, messageOf } from "../view-actions/refusal.ts";
import { sentence } from "./show.ts";
import { type ChatPlace, chatPath, chatsPath, samePlace } from "./talk.ts";

export type ChatAction = "new" | "send" | "reopen" | "rename" | "end" | "delete";

/** The button's label; an action that asks first says so with `…`. */
export const CHAT_ACTION_LABELS: Readonly<Record<ChatAction, string>> = Object.freeze({
  new: "New chat",
  send: "Send",
  reopen: "Reopen",
  rename: "Rename",
  end: "End chat…",
  delete: "Delete…",
});

/**
 * What a chat offers, New chat aside: an open one Send, an ended one Reopen.
 * One whose file is invalid can only be ended, and only while it is open (§9.3).
 */
export function chatActions(chat: Pick<ChatView, "open" | "problem">): ChatAction[] {
  if (chat.problem !== undefined) return chat.open ? ["end"] : [];
  return chat.open ? ["send", "rename", "end", "delete"] : ["reopen", "rename", "delete"];
}

// ── Requests ──────────────────────────────────────────────────────────────────

/** The chat an action is about; an inbox item that lists one knows no more of it. */
export type ChatSubject = Pick<ChatView, "id" | "project" | "title">;

/** One request to the engine. */
export interface ChatRequest {
  readonly action: ChatAction;
  readonly project: string;
  /** The chat it acts on; `null` for New chat. */
  readonly chat: string | null;
  /** That chat's title when the person acted. */
  readonly title: string;
  readonly method: "POST" | "PATCH" | "DELETE";
  readonly path: string;
  readonly body?: Readonly<Record<string, unknown>>;
}

/** Opens a chat, with its first message when one is typed. */
export function newChatRequest(project: string, message = ""): ChatRequest {
  const path = chatsPath(project);
  const body = message.trim() === "" ? {} : { message };
  return { action: "new", project, chat: null, title: "", method: "POST", path, body };
}

export function sendRequest(chat: ChatSubject, text: string): ChatRequest {
  return request("send", chat, "POST", "/messages", { text });
}

export function renameRequest(chat: ChatSubject, title: string): ChatRequest {
  return request("rename", chat, "PATCH", "", { title: title.trim() });
}

export function reopenRequest(chat: ChatSubject): ChatRequest {
  return request("reopen", chat, "POST", "/reopen");
}

function request(
  action: ChatAction,
  chat: ChatSubject,
  method: ChatRequest["method"],
  under: string,
  body?: Record<string, unknown>,
): ChatRequest {
  return {
    action,
    project: chat.project,
    chat: chat.id,
    title: chat.title,
    method,
    path: `${chatPath(chat.id)}${under}`,
    ...(body === undefined ? {} : { body }),
  };
}

/** Why a message can't be sent, before the engine says so; `null` when it can. */
export function messageProblem(text: string): string | null {
  const over = [...text].length - CHAT_MESSAGE_MAX;
  if (over <= 0) return null;
  const many = (n: number) => String(n).replace(/\B(?=(\d{3})+$)/g, ",");
  return `A message holds at most ${many(CHAT_MESSAGE_MAX)} characters; this one has ${many(over)} too many.`;
}

/** Why a title can't be used; `null` when it can. */
export function titleProblem(title: string): string | null {
  const text = title.trim();
  if (text === "") return "A chat needs a title.";
  if (/[\r\n]/.test(text)) return "A title is one line.";
  if ([...text].length > CHAT_TITLE_MAX) {
    return `A title holds at most ${CHAT_TITLE_MAX} characters.`;
  }
  return null;
}

// ── Questions ─────────────────────────────────────────────────────────────────

/**
 * What is asked before an action, and its answers: `keep` changes nothing
 * (Enter and Esc pick it), `act` sends `requests`, in order, as they are.
 */
export interface ChatQuestion {
  readonly text: string;
  readonly keep: string;
  readonly act: string;
  readonly requests: readonly ChatRequest[];
  /** More answers that act, each with its own requests. */
  readonly others?: readonly { readonly act: string; readonly requests: readonly ChatRequest[] }[];
  /** When another chat is in the way: the chat to go on in instead, and that answer's label. */
  readonly go?: { readonly chat: string; readonly label: string };
  /** What the view showed when it asked. */
  readonly at: ChatPlace;
  /**
   * The chat that is ended or deleted, and whether it was open; `null` when
   * it is one of several, maybe of other projects, which the view doesn't follow.
   */
  readonly about: { readonly chat: string; readonly open: boolean } | null;
}

/** End chat's question. */
export function endQuestion(chat: ChatSubject): ChatQuestion {
  return {
    text: `End “${chat.title}”? Its agent is ended. The messages stay, and you can reopen the chat.`,
    keep: "Keep it open",
    act: "End chat",
    requests: [request("end", chat, "POST", "/end")],
    at: { project: chat.project, chat: chat.id },
    about: { chat: chat.id, open: true },
  };
}

/** Delete's question. */
export function deleteQuestion(chat: ChatSubject & Pick<ChatView, "open">): ChatQuestion {
  const ends = chat.open ? " It is open: its agent is ended first." : "";
  return {
    text: `Delete “${chat.title}” with its messages?${ends} The drafts it proposed stay.`,
    keep: "Keep it",
    act: "Delete chat",
    requests: [request("delete", chat, "DELETE", "")],
    at: { project: chat.project, chat: chat.id },
    about: { chat: chat.id, open: chat.open },
  };
}

/**
 * What stands before New chat or Reopen (`start`): a project has one open
 * chat at a time (§9.3), so while there is one, the question offers to go to
 * it or to end it first. `null` when nothing is in the way.
 */
export function startQuestion(
  start: ChatRequest,
  chats: readonly ChatView[],
  at: ChatPlace,
): ChatQuestion | null {
  const open = chats.find((chat) => chat.open && chat.id !== start.chat);
  if (open === undefined) return null;
  return {
    text: `“${open.title}” is open, and a project has one open chat at a time. Go on in it, or end it first: its agent is ended, and its messages stay.`,
    keep: "Cancel",
    act: start.action === "reopen" ? "End it and reopen this one" : "End it and start a new one",
    requests: [request("end", open, "POST", "/end"), start],
    go: { chat: open.id, label: "Go to it" },
    at,
    about: { chat: open.id, open: true },
  };
}

/** The open chats a refusal for a node's `[chat] max_open` names (§9.3); none for any other. */
function chatsInTheWay(error: unknown): OpenChat[] {
  const { chats } = detailsOf(error);
  if (codeOf(error) !== "at_capacity" || !Array.isArray(chats)) return [];
  return chats.filter(
    (c): c is OpenChat =>
      typeof c?.id === "string" && typeof c.title === "string" && typeof c.project === "string",
  );
}

/**
 * What a refused New chat or Reopen offers when its node has as many open
 * chats as it may (§9.3): to end one of them, and then go on with `refused`.
 * `null` for any other refusal. {@link chatFailed} says why.
 */
export function fullQuestion(
  refused: ChatRequest,
  error: unknown,
  at: ChatPlace,
): ChatQuestion | null {
  const [first, ...others] = chatsInTheWay(error).map((chat) => ({
    act: `End “${shortTitle(chat.title)}” (${chat.project})`,
    requests: [request("end", chat, "POST", "/end"), refused],
  }));
  if (first === undefined) return null;
  const then = refused.action === "reopen" ? "reopen this one" : "start yours";
  return {
    text: `End ${others.length === 0 ? "it" : "one of them"} and ${then}? Its agent is ended, and its messages stay.`,
    keep: "Not now",
    ...first,
    ...(others.length > 0 ? { others } : {}),
    at,
    about: null,
  };
}

function shortTitle(title: string): string {
  const characters = [...title];
  return characters.length <= 30 ? title : `${characters.slice(0, 29).join("").trimEnd()}…`;
}

/**
 * Whether a question still stands: the view shows what it showed, and the
 * chat is as the question says. One that doesn't is taken back, not answered.
 */
export function questionStands(
  question: ChatQuestion,
  chats: readonly Pick<ChatView, "id" | "open">[],
  at: ChatPlace,
): boolean {
  if (!samePlace(question.at, at)) return false;
  if (question.about === null) return true;
  const { chat, open } = question.about;
  return chats.some((c) => c.id === chat && c.open === open);
}

// ── What came of it ───────────────────────────────────────────────────────────

/** A line about an action that was sent. */
export interface ChatOutcome {
  text: string;
  error: boolean;
  /** The project and the chat in which it is shown. */
  project: string;
  /** `null` for one about the project's chats, shown with any of them. */
  chat: string | null;
}

/** Whether a line belongs in what the view shows now: another chat's or project's doesn't. */
export function showsOutcome(outcome: ChatOutcome, at: ChatPlace): boolean {
  return outcome.project === at.project && (outcome.chat === null || outcome.chat === at.chat);
}

/** What a request that worked says; `null` when the chat itself shows it. */
export function chatDone(done: ChatRequest): ChatOutcome | null {
  const { action, project, chat, title } = done;
  const say = (text: string, about = chat) => ({ text, error: false, project, chat: about });
  switch (action) {
    case "rename":
      return say(`Renamed to “${String(done.body?.title)}”.`);
    case "end":
      return say(`Ended “${title}”.`);
    case "delete":
      return say(`Deleted “${title}”. The drafts it proposed stay.`, null);
    default:
      return null;
  }
}

/**
 * What a refused or failed request says, with the engine's reason.
 *
 * @param more.asked What the view showed when the person asked: the line
 *   belongs there, also when the request was about another chat, maybe of
 *   another project, that stood in the way.
 * @param more.before The request of the same {@link ChatQuestion} that had
 *   worked by then: what it did stands, so the line says that first.
 */
export function chatFailed(
  failed: ChatRequest,
  error: unknown,
  now: Date,
  { asked, before }: { asked?: ChatPlace; before?: ChatRequest | undefined } = {},
): ChatOutcome {
  const { action, title } = failed;
  const what: Readonly<Record<ChatAction, string>> = {
    new: "Couldn't open a chat",
    send: "Not sent",
    reopen: `Couldn't reopen “${title}”`,
    rename: `“${title}” wasn't renamed`,
    end: `Couldn't end “${title}”`,
    delete: `Couldn't delete “${title}”`,
  };
  const done = before === undefined ? null : chatDone(before);
  const first = done === null ? "" : `${done.text} `;
  const { project } = asked ?? failed;
  const chat = failed.chat === null ? null : (asked ?? failed).chat;
  return { text: `${first}${what[action]}: ${refusal(error, now)}`, error: true, project, chat };
}

function refusal(error: unknown, now: Date): string {
  const { until, node } = detailsOf(error);
  switch (codeOf(error)) {
    case "at_capacity": {
      const chats = chatsInTheWay(error).map((c) => `“${c.title}” in ${c.project}`);
      if (chats.length === 0 || typeof node !== "string") return sentence(messageOf(error));
      return `${node} has as many open chats as it may: ${chats.join(", ")}.`;
    }
    case "accounts_exhausted":
      return typeof until === "string"
        ? `no account of the pool is free until ${resetText(until, now)}.`
        : sentence(messageOf(error));
    case "chat_open":
      return "the project has an open chat already. Go on in it, or end it first.";
    case "chat_ended":
      return "the chat has ended. Reopen it to go on.";
    case "unknown_chat":
    case "not_found":
      return "the chat is gone.";
    default:
      return sentence(messageOf(error));
  }
}

/**
 * The chat a New chat under way has opened, once the project's chats have it:
 * a view goes there at once, so it shows what the start waits for. It does so
 * once, and not after it showed anything else since New chat.
 *
 * @param before The project's chats when New chat was sent, by id.
 */
export function startedChat(
  chats: readonly Pick<ChatView, "id" | "open">[],
  before: ReadonlySet<string>,
): string | null {
  return chats.find((chat) => chat.open && !before.has(chat.id))?.id ?? null;
}

/** What an ended chat says of text typed in it and not sent, which its input no longer shows. */
export const CHAT_KEPT =
  "What you typed isn't lost: it is in the input again once the chat is reopened.";

/** Whether a refused first request of a {@link ChatQuestion} needn't stop the next: the chat had ended already. */
export function alreadyEnded(failed: ChatRequest, error: unknown): boolean {
  return (
    failed.action === "end" &&
    ["chat_ended", "unknown_chat", "not_found"].includes(codeOf(error) ?? "")
  );
}

/**
 * Where a view goes once a request worked: to the chat it opened, or, from a
 * chat that was deleted, to the project's own (`null`). `undefined`: it stays,
 * as it also does when the person is somewhere else than where they asked. A
 * New chat's view that went elsewhere and came back stays too, without asking
 * here (`startedChat`).
 *
 * @param asked What the view showed when the request was sent.
 * @param at What it shows now.
 */
export function goesTo(
  done: ChatRequest,
  answer: unknown,
  asked: ChatPlace,
  at: ChatPlace,
): string | null | undefined {
  if (!samePlace(asked, at) || done.project !== at.project) return undefined;
  if (done.action === "delete") return done.chat === at.chat ? null : undefined;
  if (done.action !== "new" && done.action !== "reopen") return undefined;
  const chat = (answer as { chat?: Partial<ChatView> } | null)?.chat;
  return typeof chat?.id === "string" && chat.project === at.project ? chat.id : undefined;
}
