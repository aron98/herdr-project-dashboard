/**
 * A chat as a view holds it: its messages in order, read a few at a time
 * (`GET /v1/chats/:id?after=<seq>`), and never another chat's.
 */
import type { ChatDetail, ChatMessage, ChatView } from "../model/chat.ts";

export type { ChatDetail, ChatMessage, ChatView };

/** A project's chats: `GET` lists them, newest first, `POST` opens one (§13.3). */
export function chatsPath(project: string): string {
  return `/v1/projects/${encodeURIComponent(project)}/chats`;
}

export function chatPath(id: string): string {
  return `/v1/chats/${encodeURIComponent(id)}`;
}

/**
 * What a view shows: a project's chat, or none (`null`) in a project without
 * one. A chat the view was asked for by id stays its place once it is gone
 * from the list, until the view goes elsewhere (`goesTo`).
 */
export interface ChatPlace {
  project: string;
  chat: string | null;
}

export function samePlace(a: ChatPlace, b: ChatPlace): boolean {
  return a.project === b.project && a.chat === b.chat;
}

/**
 * The chat a view shows (§3.1): the one asked for, else the open one, else
 * the newest. `undefined` when the project has no chat, or not that one.
 *
 * @param chats The project's chats, newest first, as the engine lists them.
 */
export function shownChat(
  chats: readonly ChatView[],
  asked: string | null | undefined,
): ChatView | undefined {
  if (asked != null) return chats.find((chat) => chat.id === asked);
  return chats.find((chat) => chat.open) ?? chats[0];
}

/** One chat's messages as far as they were read, and the chat as last read. */
export interface ChatTalk {
  readonly project: string;
  readonly id: string;
  /** `null` until the first answer. */
  readonly chat: ChatView | null;
  /** In order, each once. */
  readonly messages: readonly ChatMessage[];
}

export function newTalk(project: string, id: string): ChatTalk {
  return { project, id, chat: null, messages: [] };
}

/** The `seq` of the last message a view has: what it asks for the messages after. */
export function lastSeq(talk: ChatTalk): number {
  return talk.messages.at(-1)?.seq ?? 0;
}

/** Where to read the messages after `after`; 0 for all of them. */
export function talkPath(id: string, after: number): string {
  return after === 0 ? chatPath(id) : `${chatPath(id)}?after=${after}`;
}

/**
 * A talk with an answer to {@link talkPath} taken in: its new messages in
 * their places, and which of the older ones wait for the agent now. An
 * answer about another chat or project changes nothing.
 *
 * `reread` asks for all the messages (`after` 0), which then replace what
 * was held: the chat has fewer messages than the view, as the person changed
 * its files (§9.3), or some in between are missing.
 */
export function mergeTalk(
  talk: ChatTalk,
  answer: ChatDetail,
  after: number,
): { talk: ChatTalk; reread: boolean } {
  const { chat } = answer;
  if (chat.id !== talk.id || chat.project !== talk.project) return { talk, reread: false };
  const last = lastSeq(talk);
  if (after > 0 && (chat.last_seq < last || after > last)) return { talk, reread: true };
  const bySeq = new Map<number, ChatMessage>();
  if (after > 0) for (const message of talk.messages) bySeq.set(message.seq, message);
  for (const message of answer.messages) bySeq.set(message.seq, message);
  const waits = new Set(chat.queued);
  const messages = [...bySeq.values()]
    .sort((a, b) => a.seq - b.seq)
    .map((message) => withWait(message, waits.has(message.seq)));
  return { talk: { ...talk, chat, messages }, reread: false };
}

function withWait(message: ChatMessage, waits: boolean): ChatMessage {
  if (message.from !== "person" || (message.queued ?? false) === waits) return message;
  const { queued: _, ...rest } = message;
  return waits ? { ...rest, queued: true } : rest;
}

/**
 * Under what a view keeps the text typed for a chat that isn't open yet: the
 * first message of the project's next one.
 */
export function newChatKey(project: string): string {
  return `new:${project}`;
}

/** What is left of what was typed once `sent` went out: anything typed meanwhile stays. */
export function leftToSend(typed: string, sent: string): string {
  return typed.startsWith(sent) ? typed.slice(sent.length) : typed;
}

/**
 * What is typed for a project's next chat (`next`) and in the chat a view
 * shows (`chat`), once it shows one: the text goes along, as the field for
 * the next one is gone from view. Of a New chat under way, the message
 * `sent` stays behind until the engine has answered, as it may still be
 * refused; it is `""` otherwise.
 */
export function carriedOver(
  next: string,
  chat: string,
  sent: string,
): { next: string; chat: string } {
  return { next: sent, chat: leftToSend(next, sent) + chat };
}
