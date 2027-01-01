/**
 * What the views need to show a project chat and act on it (spec §3.1, §3.4,
 * §9.3): which chat shows and its messages in order (`talk.ts`), what its
 * entries and its status line say (`show.ts`), and the person's actions, the
 * questions some ask first, and what came of them (`actions.ts`). Pure and
 * without zod, so the web board and the mods share it
 * (`@herdr-board/core/chat-views`).
 */
export { CHAT_MESSAGE_MAX, CHAT_TITLE_MAX } from "../model/chat-limits.ts";
export * from "./actions.ts";
export * from "./show.ts";
export * from "./talk.ts";
