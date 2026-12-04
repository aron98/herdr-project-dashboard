/**
 * The workflow's constant names (§6), without the schemas: what the web
 * board's workflow page needs, so its bundle doesn't take in zod.
 */

export const STATE_CATEGORIES = ["todo", "active", "review", "done", "cancelled"] as const;

/** `from = "*"` means any state (§6.2). */
export const ANY_STATE = "*";
