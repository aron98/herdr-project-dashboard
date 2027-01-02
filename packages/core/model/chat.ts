/**
 * Project chats (§9.3): a chat and its messages, as the engine keeps them in
 * `runtime/chats/<project>/<id>.json` and `<id>.jsonl`, and as the API gives
 * them.
 */
import { z } from "zod";
import { CHAT_TITLE_MAX } from "./chat-limits.ts";
import { DateTimeSchema, IdSchema } from "./common.ts";
import type { Run } from "./run.ts";

export * from "./chat-limits.ts";

/** A chat's id: `c_` and 12 hex digits. */
export const CHAT_ID_PATTERN = /^c_[0-9a-f]{12}$/;
export const ChatIdSchema = z.string().regex(CHAT_ID_PATTERN, "must be a chat's id");

/** Why the engine ended a chat's run: the person's End chat, the idle timeout, a delete. */
export const CHAT_ENDS = ["person", "idle", "deleted"] as const;
export const ChatEndSchema = z.enum(CHAT_ENDS);
export type ChatEnd = z.infer<typeof ChatEndSchema>;

export const ChatTitleSchema = z
  .string()
  .refine((title) => title.trim() !== "", { message: "must not be blank" })
  .refine((title) => !/[\r\n]/.test(title), { message: "must be one line" })
  .refine((title) => [...title].length <= CHAT_TITLE_MAX, {
    message: `must be at most ${CHAT_TITLE_MAX} characters`,
  });

/** What an engine's note is about. */
export const ChatNoteSchema = z.discriminatedUnion("kind", [
  /** The chat submitted a draft. */
  z.strictObject({ kind: z.literal("draft"), draft: z.string().min(1) }),
  /** The agent rests without having replied to the message it was given. */
  z.strictObject({ kind: z.literal("no_reply") }),
  /** Whether the message just typed in reached the agent isn't known; it isn't typed in again. */
  z.strictObject({ kind: z.literal("unconfirmed") }),
  /** The agent asks something in its terminal. */
  z.strictObject({ kind: z.literal("blocked") }),
  /** The chat ended, and why. */
  z.strictObject({ kind: z.literal("ended"), ended: ChatEndSchema }),
  /** The run failed; the note's text has its error. */
  z.strictObject({ kind: z.literal("failed") }),
  /** A new run took over at a usage limit (§7.11). */
  z.strictObject({ kind: z.literal("handed_off"), from: z.string().min(1) }),
]);
export type ChatNote = z.infer<typeof ChatNoteSchema>;

export const CHAT_AUTHORS = ["person", "agent", "engine"] as const;
export const ChatAuthorSchema = z.enum(CHAT_AUTHORS);
export type ChatAuthor = z.infer<typeof ChatAuthorSchema>;

export const ChatMessageSchema = z
  .strictObject({
    /** Counted within the chat, from 1. */
    seq: z.int().positive(),
    at: DateTimeSchema,
    from: ChatAuthorSchema,
    text: z.string(),
    /** The run it was sent to or by; `null` for a message no run has got yet. */
    run: z.string().min(1).nullable(),
    /**
     * Set on a person's message until it is typed into the agent's terminal, and
     * again when its run stopped at a usage limit before it replied (§7.11).
     */
    queued: z.literal(true).optional(),
    /** On an engine's note: what it is about. */
    about: ChatNoteSchema.optional(),
  })
  .superRefine((message, ctx) => {
    if (message.queued && message.from !== "person") {
      ctx.addIssue({ code: "custom", message: "only a person's message waits", path: ["queued"] });
    }
    if ((message.about !== undefined) !== (message.from === "engine")) {
      ctx.addIssue({
        code: "custom",
        message: "an engine's note, and nothing else, says what it is about",
        path: ["about"],
      });
    }
  });
export type ChatMessage = z.infer<typeof ChatMessageSchema>;

/**
 * A chat's own file, `runtime/chats/<project>/<id>.json`. Its runs are those
 * that name it (`Run.chat`), so they aren't repeated here.
 */
export const ChatRecordSchema = z.strictObject({
  id: ChatIdSchema,
  project: IdSchema,
  title: ChatTitleSchema,
  /** Whether the person named it, so its first message doesn't. */
  named: z.literal(true).optional(),
  created: DateTimeSchema,
  /** When it last changed: a message, a rename, a run. */
  updated: DateTimeSchema,
  /** The messages its agent was last given and hasn't replied to since, and when it got them. */
  awaiting: z
    .strictObject({ seqs: z.array(z.int().positive()).min(1), at: DateTimeSchema })
    .optional(),
  /** The last run whose end the chat's messages tell of. */
  closed: z.string().min(1).optional(),
});
export type ChatRecord = z.infer<typeof ChatRecordSchema>;

/** What a chat's agent does (§7.8); `null` once the chat has ended. */
export type ChatAgent = "working" | "resting" | "blocked" | null;

/**
 * What a chat that starts waits for (§9.3): its project's clone, made on the
 * node if missing; the fetch and its worktree; its agent, until that reports
 * something and has its task.
 */
export type ChatStep = "clone" | "checkout" | "agent";

/** A chat in the refusal of another for `[chat] max_open` (§9.3): `details.chats` of its `at_capacity`. */
export type OpenChat = Pick<ChatView, "id" | "title" | "project">;

/** One of a chat's runs, as the API shows it with the chat. */
export type ChatRunView = Pick<
  Run,
  "id" | "state" | "node" | "terminal" | "started_at" | "ended_at"
> &
  Partial<Pick<Run, "account" | "model" | "ended" | "error" | "limit">>;

/** A chat as `GET /v1/projects/:slug/chats` lists it (§13.3). */
export interface ChatView {
  id: string;
  title: string;
  project: string;
  created: string;
  updated: string;
  /** Whether it is open: its run is unfinished, or its hand-off waits. */
  open: boolean;
  agent: ChatAgent;
  /** While it starts: what it waits for. */
  step?: ChatStep;
  /** Its runs, oldest first; the last is the current one. */
  runs: ChatRunView[];
  /** The `seq` of its last message; 0 without one. */
  last_seq: number;
  /** The `seq`s of the person's messages that still wait for the agent, so a view needn't read them again. */
  queued: number[];
  /**
   * While its hand-off waits (§7.11): until when no account fits; `null`
   * when something else holds it back.
   */
  handoff_wait?: { until: string | null };
  /**
   * What is wrong with its file, for an open chat whose file is invalid
   * (§9.3): only its runs are known then, and all it can do is end.
   */
  problem?: string;
}

/** What `GET /v1/chats/:id` answers: the chat and its messages after `?after=`. */
export interface ChatDetail {
  chat: ChatView;
  messages: ChatMessage[];
}
