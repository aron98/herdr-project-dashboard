/**
 * The limits of a project chat (§9.3), apart from `chat.ts`, which has the
 * schemas: no zod here, since the web board and the mods bundle it.
 */

/** The most characters a person's message holds. */
export const CHAT_MESSAGE_MAX = 8_000;
/** The most characters an agent's reply holds. */
export const CHAT_REPLY_MAX = 32_000;
/** The most characters of a chat's title, and of the title of a draft it proposes. */
export const CHAT_TITLE_MAX = 60;
/** The most drafts of one chat that are neither accepted nor discarded. */
export const CHAT_MAX_DRAFTS = 3;
