/** Agent runs (§5.3, §7.6, §7.8), recorded in `runtime/runs.jsonl`. */
import { z } from "zod";
import { LimitReasonSchema, TierSchema } from "./accounts.ts";
import { ChatEndSchema, ChatIdSchema } from "./chat.ts";
import { DateTimeSchema, IdSchema, TicketKeySchema } from "./common.ts";
import { HARNESSES } from "./harness.ts";
import { ElevationRequestedSchema, RunPermissionsSchema } from "./permissions.ts";

/** Implementation (§7), review (§8), planning (§9.1) and chat (§9.3) runs. */
export const RUN_KINDS = ["implement", "review", "plan", "chat"] as const;
export const RunKindSchema = z.enum(RUN_KINDS);
export type RunKind = z.infer<typeof RunKindSchema>;

export const RUN_STATES = [
  "starting",
  "working",
  "blocked",
  "submitted",
  "failed",
  "stopped",
  "cancelled",
] as const;
export const RunStateSchema = z.enum(RUN_STATES);
export type RunState = z.infer<typeof RunStateSchema>;

/**
 * The usage limit a run stopped at (§7.11): the account it used, why, and
 * until when the account is out.
 */
export const RunLimitSchema = z.strictObject({
  account: IdSchema,
  reason: LimitReasonSchema,
  until: DateTimeSchema,
});
export type RunLimit = z.infer<typeof RunLimitSchema>;

/**
 * The sign-in screen a run's agent stopped at (§7.8): the agent, since when,
 * and which of its logins on the node it is: the account's own (one with an
 * `env`, §7.11), or the one in a sandbox; the node's own without either.
 */
export const RunSignInSchema = z.strictObject({
  agent: z.enum(HARNESSES),
  account: IdSchema.optional(),
  sandbox: z.literal("omac").optional(),
  at: DateTimeSchema,
});
export type RunSignIn = z.infer<typeof RunSignInSchema>;

/** States in which a run is over; any other state is an unfinished run (§7.1). */
export const FINISHED_RUN_STATES: readonly RunState[] = [
  "submitted",
  "failed",
  "stopped",
  "cancelled",
];

/** States only a run with a terminal can reach (§7.8); a run can fail or be cancelled before. */
const TERMINAL_STATES: readonly RunState[] = ["working", "blocked", "submitted", "stopped"];

export const RunSchema = z
  .looseObject({
    id: z.string().min(1),
    kind: RunKindSchema,
    project: IdSchema,
    /** Null for planning and chat runs, which belong to a project. */
    ticket: TicketKeySchema.nullable(),
    profile: IdSchema,
    node: IdSchema,
    /** The terminal's address, such as `gpu-box/t7`, once it has started. */
    terminal: z.string().min(1).nullable(),
    worktree: z.string().min(1).nullable(),
    branch: z.string().min(1).nullable(),
    state: RunStateSchema,
    /** The one-line summary from `board submit`. */
    summary: z.string().optional(),
    /**
     * When the agent submitted its work (`board submit`, §7.6). The run stays
     * unfinished until its agent goes idle (§7.8).
     */
    submitted_at: DateTimeSchema.optional(),
    /** A planning run's request: the person's prompt (§9.1), written to `.board/request.md`. */
    prompt: z.string().optional(),
    /** A chat run's chat (§9.3). */
    chat: ChatIdSchema.optional(),
    /** Why the engine ended a chat run (§9.3); left out by one that failed or was handed off. */
    ended: ChatEndSchema.optional(),
    /**
     * Set on a chat run whose task is typed in (`task = "send"`, §7.6) from
     * before its agent starts until the task is in, so an engine that starts
     * again knows an agent that never got it (§9.3).
     */
    task_due: z.literal(true).optional(),
    /**
     * A review run's diff (§8.2): the base and the submitted commit it
     * reviews, each `<branch>@<commit>` as in the review file (§5.4). On an
     * implementation run, `head` is the commit it submitted (§7.6), which
     * its review reads whatever the agent commits afterwards (§8.2.1).
     */
    base: z.string().min(1).optional(),
    head: z.string().min(1).optional(),
    /**
     * With an account pool (§7.11): the account the run uses, the model and
     * effort it runs, and its tier.
     */
    account: IdSchema.optional(),
    model: z.string().min(1).optional(),
    effort: z.string().min(1).optional(),
    tier: TierSchema.optional(),
    /**
     * Set on a run that stopped at its account's usage limit before it
     * submitted (§7.11): it is handed off to another account, and raises no
     * `agent_stopped` item.
     */
    limit: RunLimitSchema.optional(),
    /**
     * Set while the run's agent stands at its sign-in screen (§7.8), and kept
     * by a run that ended there; removed when the agent goes on.
     */
    sign_in: RunSignInSchema.optional(),
    /** The run this one took over from after a usage limit (§7.11). */
    handed_off_from: z.string().min(1).optional(),
    /** The run that took over from this one after its usage limit (§7.11). */
    handed_off_to: z.string().min(1).optional(),
    /**
     * Why its hand-off never starts: its elevated sets can't be granted any
     * more, since the project now runs unsandboxed (§7.12). The run is the
     * person's then, with an `agent_stopped` item.
     */
    handoff_refused: z.string().min(1).optional(),
    /**
     * Why its hand-off waits while its agent is signed out on the node
     * (§7.8), for its `agent_stopped` item; removed once it doesn't.
     */
    handoff_held: z.string().min(1).optional(),
    /**
     * An implementation run's expected head (§7.5, §8.5): the head of
     * `board/<KEY>` on the remote that its preparation fetched and took in,
     * which its push may replace and nothing else; `""` when the remote had
     * no such branch, so the push must create it. Left out when the remote
     * branch had diverged from the run's (its push is refused), and on runs
     * prepared before the engine recorded it.
     */
    expected_head: z.union([z.literal(""), z.string().regex(/^[0-9a-f]{4,64}$/)]).optional(),
    /** Set when the remote branch had diverged from the run's at its preparation (§8.5). */
    diverged: z.literal(true).optional(),
    /**
     * The contract the run's `board-bridge` sidecar sent when it exchanged
     * its code (§4.6, §7.9): it keeps it as long as the run lasts, so an
     * update whose engine wouldn't serve it waits for the run to end.
     */
    bridge_contract: z.int().positive().optional(),
    /**
     * Set when the engine cancelled the run during its start, because its
     * ticket was moved or its hand-off dropped (§7.6, §7.11), not the person:
     * no agent worked, so it isn't a round's rework run (§8.3).
     */
    dropped: z.literal(true).optional(),
    /**
     * Set on a `stopped` run that only the stop grace ended (§7.8): its agent
     * rested without submitting, and may have asked something. While nothing
     * came after it, the run goes on when its agent works again. Removed
     * once the terminal ends, as nobody can answer there any more.
     */
    rested: z.literal(true).optional(),
    /** Why the run failed before or while starting (§7.5, §7.6), for the person. */
    error: z.string().optional(),
    started_at: DateTimeSchema,
    ended_at: DateTimeSchema.nullable(),
    /**
     * When the `cleanup` effect removed the run's worktree and finished
     * terminal (§6.3, §12.2), so it isn't done again.
     */
    cleaned_at: DateTimeSchema.optional(),
    /**
     * When the `cleanup` effect removed the run's finished terminal on its
     * own, as the ticket closed (`[cleanup] terminals = "at_close"`, §6.3),
     * before the worktree goes.
     */
    terminal_cleaned_at: DateTimeSchema.optional(),
    /**
     * The permission sets the run was granted (§5.3, §7.12); left out by
     * runs recorded before sets existed.
     */
    permissions: RunPermissionsSchema.optional(),
    /** The sets the run ended to ask for, and why (§7.12). */
    elevation_requested: ElevationRequestedSchema.optional(),
  })
  .superRefine((run, ctx) => {
    if ((run.kind === "chat") !== (run.chat !== undefined)) {
      ctx.addIssue({
        code: "custom",
        message:
          run.kind === "chat" ? "a chat run names its chat" : `a ${run.kind} run has no chat`,
        path: ["chat"],
      });
    }
    if (run.kind === "chat" && run.ticket !== null) {
      ctx.addIssue({ code: "custom", message: "a chat run has no ticket", path: ["ticket"] });
    }
    if (run.kind !== "plan" && run.kind !== "chat" && run.ticket === null) {
      ctx.addIssue({
        code: "custom",
        message: `a ${run.kind} run belongs to a ticket`,
        path: ["ticket"],
      });
    }
    const finished = FINISHED_RUN_STATES.includes(run.state);
    if (!finished && run.ended_at !== null) {
      ctx.addIssue({
        code: "custom",
        message: `a ${run.state} run hasn't ended`,
        path: ["ended_at"],
      });
    }
    if (finished && run.ended_at === null) {
      ctx.addIssue({ code: "custom", message: `a ${run.state} run has ended`, path: ["ended_at"] });
    }
    if (TERMINAL_STATES.includes(run.state) && run.terminal === null) {
      ctx.addIssue({ code: "custom", message: "a started run has a terminal", path: ["terminal"] });
    }
    if (run.ended_at !== null && Date.parse(run.ended_at) < Date.parse(run.started_at)) {
      ctx.addIssue({ code: "custom", message: "a run ends after it starts", path: ["ended_at"] });
    }
  });
export type Run = z.infer<typeof RunSchema>;

/**
 * A run as `GET /v1/tickets/:key/runs` lists it (§13.3): with
 * `handoff_wait` while it stopped at a usage limit and its hand-off waits
 * (§7.11), and `restartable` on a review run the person can restart (§7.8).
 */
export type ListedRun = Run & {
  handoff_wait?: HandoffWait | undefined;
  /**
   * Set on a review run the person can restart (§7.8): it ended without
   * submitting, it is its ticket's latest run, and the ticket is still in
   * the review it was started for.
   */
  restartable?: true | undefined;
};

/** What a hand-off waits for (§7.11). */
export interface HandoffWait {
  /**
   * When an account that fits is available again; `null` when the hand-off
   * isn't waiting for an account (it starts with the dispatcher's next
   * pass, or something else holds it back, such as its node).
   */
  until: string | null;
  /** Why it waits while its agent is signed out on its node (§7.8). */
  reason?: string;
}
