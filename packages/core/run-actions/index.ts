/**
 * The person's actions on a run (§7.8, §13.3): **restart**, **take over**
 * and **cancel**, as the inbox, the Runs tab and `board run` offer them.
 * Which actions an inbox item or a run offers, the question asked before
 * one, the endpoint, and what the engine's answer or refusal says. Pure, so
 * the mods (bundled into their `lib/`), the web board and the CLI share it.
 */
import { awaitsAcceptance } from "../discovery/acceptance.ts";
import type { InboxKind } from "../model/inbox.ts";
import { latestImplementationRun } from "../model/latest-run.ts";
import type { ListedRun, Run, RunKind } from "../model/run.ts";
import type { StateCategory } from "../model/workflow.ts";
import { setList } from "../permissions/views.ts";

export { agentReachable, offersAgent } from "../model/reachable-run.ts";
export * from "../permissions/views.ts";

export const RUN_ACTIONS = ["restart", "take-over", "cancel"] as const;
export type RunAction = (typeof RUN_ACTIONS)[number];

/** The button's label. */
export const RUN_ACTION_LABELS: Readonly<Record<RunAction, string>> = Object.freeze({
  restart: "Restart",
  "take-over": "Take over",
  cancel: "Cancel run",
});

/** What the action does, in the infinitive (`Couldn't take over DASH-4`). */
const VERBS: Readonly<Record<RunAction, string>> = Object.freeze({
  restart: "restart",
  "take-over": "take over",
  cancel: "cancel the run of",
});

/** The endpoint of an action on a run (§13.3). */
export function runActionPath(run: string, action: RunAction): string {
  return `/v1/runs/${encodeURIComponent(run)}/${action}`;
}

/**
 * Whether the action asks first: take over and cancel end the agent for
 * good, and a restart that grants permission sets again (`sets`) is the
 * person's sign-off of them (§7.12).
 */
export function asksFirst(action: RunAction, sets: readonly string[] = []): boolean {
  return action !== "restart" || sets.length > 0;
}

/**
 * The question before an action that asks first, and its two answers: the
 * first keeps things as they are (Enter and Esc pick it), the second acts.
 *
 * @param subject The ticket's key, or what names a planning run.
 * @param hasTicket Whether the run has a ticket; a planning run has none.
 * @param sets The permission sets a restart grants again (§7.12).
 */
export function runActionQuestion(
  action: RunAction,
  subject: string,
  hasTicket: boolean,
  sets: readonly string[] = [],
): { text: string; keep: string; act: string } {
  if (action === "restart") {
    return {
      text: `Restart ${subject}?${sets.length > 0 ? ` This approves ${setList(sets)} again for the new run.` : ""}`,
      keep: "Not now",
      act: "Restart",
    };
  }
  if (action === "take-over") {
    return {
      text: `Take over ${subject}? Its agent is ended, and the ticket goes back to where agents pick it up, set to agent: never, so no agent takes it again until you change that.`,
      keep: "Keep the agent",
      act: "Take over",
    };
  }
  return {
    text: `Cancel the run of ${subject}? Its agent is ended and the run is cancelled${hasTicket ? "; the ticket stays where it is" : ""}.`,
    keep: "Keep the run",
    act: "Cancel run",
  };
}

/**
 * The actions an inbox item offers (§3.1 Level 1, §7.8). An implementation
 * run's stopped item (`agent_stopped`) offers restart, take over and cancel;
 * its blocked item (`agent_blocked`) take over and cancel, next to "Go to
 * agent". Any other run's item, a review run's or a planning run's, offers
 * cancel, and its stopped item restart too while the engine says that the
 * run can be restarted (`restartable`): only implementation runs are taken over.
 * A chat run's item offers none: a chat is ended from the chat (§9.3).
 * An item that doesn't say its run's kind is treated the same way. Restart
 * and take over need the ticket in an `active` state (§7.8): an
 * implementation run's item whose ticket is in another state, such as
 * `review`, or doesn't say its state's category, offers cancel only. A
 * ticket made of an outsider's issue isn't restarted until the person
 * accepts it (§14.7): its item offers take over and cancel. So does one of a
 * paused project, where nothing starts (§7.1).
 */
export function inboxRunActions(item: {
  kind: InboxKind;
  ticket: string | null;
  run?: string | null | undefined;
  run_kind?: RunKind | null | undefined;
  state_category?: StateCategory | null | undefined;
  awaits_acceptance?: boolean | undefined;
  restartable?: boolean | undefined;
  paused?: boolean | undefined;
}): RunAction[] {
  if (typeof item.run !== "string" || item.run === "") return [];
  if (item.kind !== "agent_stopped" && item.kind !== "agent_blocked") return [];
  // A chat is ended from the chat (§9.3).
  if (item.run_kind === "chat") return [];
  if (item.ticket === null || item.run_kind !== "implement") {
    return item.kind === "agent_stopped" && item.restartable === true && item.paused !== true
      ? ["restart", "cancel"]
      : ["cancel"];
  }
  if (item.state_category !== "active") return ["cancel"];
  return item.kind === "agent_stopped" && item.awaits_acceptance !== true && item.paused !== true
    ? ["restart", "take-over", "cancel"]
    : ["take-over", "cancel"];
}

/**
 * The run a ticket's key stands for in `board run <KEY>` (§13.4): its latest
 * implementation run, or for restart and cancel its review run while that
 * can be restarted (`restartable`, §7.8), as the ticket then waits for it. A
 * review run that is `cancelled` already can only be restarted.
 */
export function runOfKey<
  R extends Pick<Run, "id" | "kind" | "state" | "started_at"> & Pick<ListedRun, "restartable">,
>(runs: readonly R[], action: RunAction): R | undefined {
  const review = runs.find((r) => r.kind === "review" && r.restartable);
  const acts = action === "restart" || (action === "cancel" && review?.state !== "cancelled");
  return review && acts ? review : latestImplementationRun(runs);
}

/** The ticket's latest implementation run, the one the Runs tab and `board run <KEY>` act on. */
export { latestImplementationRun } from "../model/latest-run.ts";

/**
 * The actions the Runs tab offers on a run, the same as the inbox (§7.8):
 * only on the ticket's latest implementation run, and not while it is
 * `submitted` or `cancelled`. A run that is still starting, or under way
 * without a terminal yet, can't be acted on; one that failed or stopped
 * before it got a terminal can. A run still under way is ended first by
 * each action. Restart and take over need the ticket in an `active` state
 * (§7.8); out of one, only cancel is offered.
 *
 * @param ticketActive Whether the ticket's state is in the `active` category.
 */
export function runTabActions(
  run: Pick<Run, "id" | "state" | "terminal">,
  latest: Pick<Run, "id"> | undefined,
  ticketActive: boolean,
): RunAction[] {
  if (latest === undefined || run.id !== latest.id) return [];
  if (run.state === "submitted" || run.state === "cancelled") return [];
  if (run.state === "starting") return [];
  const underWay = run.state === "working" || run.state === "blocked";
  if (underWay && run.terminal === null) return [];
  return ticketActive ? [...RUN_ACTIONS] : ["cancel"];
}

/** What the Runs tab shows on a run: its actions, and a line when some wait. */
export interface RunTabOffer {
  actions: RunAction[];
  /** Why Restart and Take over aren't offered yet; null when nothing waits. */
  note: string | null;
  /** Whether the note says something went wrong. */
  error: boolean;
}

/**
 * The Runs tab's actions on a run ({@link runTabActions}) while the
 * project's workflow, which says whether the ticket's state is `active`,
 * may not be loaded. Until it is, no action is offered and a line says so;
 * if it can't be loaded, the line says why, and only Cancel run, which
 * doesn't depend on the state, is offered.
 *
 * A review run whose hand-off waits offers Cancel run whatever the ticket's
 * state (§3.1, §7.11): no inbox item stands for it. One the engine says can
 * be restarted (`restartable`, §7.8) offers Restart, and Cancel run unless it
 * is cancelled already.
 *
 * @param ticketActive Whether the ticket's state is `active`; null until the workflow is loaded.
 * @param workflowProblem Why the workflow couldn't be loaded, if it couldn't.
 * @param ticket The run's ticket: one that waits for the person's acceptance
 *   isn't restarted (§14.7), and a line says so.
 */
export function runTabOffer(
  run: Pick<ListedRun, "id" | "state" | "terminal"> &
    Partial<Pick<ListedRun, "kind" | "handoff_wait" | "restartable">>,
  latest: Pick<Run, "id"> | undefined,
  ticketActive: boolean | null,
  workflowProblem: string | null = null,
  ticket: { from_outside?: unknown } = {},
): RunTabOffer {
  if (run.kind === "review" && run.handoff_wait !== undefined) {
    return { actions: ["cancel"], note: null, error: false };
  }
  if (run.kind === "review" && run.restartable) {
    const actions: RunAction[] = run.state === "cancelled" ? ["restart"] : ["restart", "cancel"];
    return { actions, note: null, error: false };
  }
  if (ticketActive !== null) {
    const actions = runTabActions(run, latest, ticketActive);
    if (!actions.includes("restart") || !awaitsAcceptance(ticket)) {
      return { actions, note: null, error: false };
    }
    return {
      actions: actions.filter((action) => action !== "restart"),
      note: "Restart shows once you accept the ticket: someone outside the sync's people wrote it on GitHub.",
      error: false,
    };
  }
  if (runTabActions(run, latest, true).length === 0)
    return { actions: [], note: null, error: false };
  if (workflowProblem === null) {
    return { actions: [], note: "Loading the project's workflow…", error: false };
  }
  const problem = workflowProblem.trim().replace(/[.!?]$/, "");
  return {
    actions: runTabActions(run, latest, false),
    note: `${problem}. Restart and Take over show once the project's workflow loads.`,
    error: true,
  };
}

/** Why the engine refused an action, by its error code (§7.8, §13.3). */
export const RUN_ACTION_REFUSALS: Readonly<Record<string, string>> = Object.freeze({
  not_restartable: "it can't be restarted",
  cannot_take_over: "it can't be taken over",
  at_capacity: "there is no room for another agent now",
  not_latest: "it is no longer the latest run",
  accounts_exhausted: "no account of the pool is available yet",
  not_cancellable: "the run is already over",
  run_starting: "the run is still starting; try again in a moment",
  no_target: "the workflow has no state to take it back to",
  needs_sign_off: "its ticket asks for a permission set that needs your sign-off first",
  unknown_permission_set: "its ticket asks for a permission set the config doesn't define",
  needs_sandbox: "its approved permission sets need sandboxed profiles",
  needs_ssh_remote: "its approved permission sets need an SSH remote",
  node_unavailable: "its node can't be reached",
  chat_run: "a chat is ended and reopened from the chat",
  not_found: "the run is gone",
  unavailable: "the engine can't act on runs",
});

/** The line shown after an action: what happened, or why it didn't. */
export interface RunActionMessage {
  text: string;
  error: boolean;
}

/**
 * What an action's answer says.
 *
 * @param subject The ticket's key, or the run's id for a planning run.
 * @param answer The engine's answer to `POST /v1/runs/:id/<action>`.
 */
export function runActionDone(
  action: RunAction,
  subject: string,
  answer: unknown,
): RunActionMessage {
  const a = (answer ?? {}) as {
    run?: Partial<Pick<Run, "permissions">> & { id?: unknown; node?: unknown };
    error?: unknown;
    ticket?: { status?: unknown };
  };
  if (action === "restart") {
    const id = typeof a.run?.id === "string" ? ` ${a.run.id}` : "";
    const node = typeof a.run?.node === "string" ? ` on ${a.run.node}` : "";
    if (typeof a.error === "string" && a.error !== "") {
      return {
        text: `Restarted ${subject}, but the new run${id} didn't start: ${a.error}`,
        error: true,
      };
    }
    const sets = a.run?.permissions?.elevation?.sets ?? [];
    const again = sets.length > 0 ? ` It has ${setList(sets)}, approved by your restart.` : "";
    return { text: `Restarted ${subject}: a new run${id} started${node}.${again}`, error: false };
  }
  if (action === "take-over") {
    const status = typeof a.ticket?.status === "string" ? ` in ${a.ticket.status}` : "";
    return {
      text: `Took over ${subject}: it is${status} with agent: never, for you to work on.`,
      error: false,
    };
  }
  return { text: `Cancelled the run of ${subject}.`, error: false };
}

/**
 * What a refused or failed action says: the refusal's reason by its code
 * (`not_restartable`, `cannot_take_over`, `at_capacity`, `not_latest`, …),
 * then the engine's own message and the code.
 *
 * @param error A `BoardApiError`, the web's `ApiFailure`, or anything thrown.
 */
export function runActionFailed(
  action: RunAction,
  subject: string,
  error: unknown,
): RunActionMessage {
  const e = (error ?? {}) as { code?: unknown; message?: unknown };
  const code = typeof e.code === "string" ? e.code : "";
  const message = typeof e.message === "string" ? e.message.trim() : String(error);
  const reason = RUN_ACTION_REFUSALS[code];
  const detail = message === "" ? "" : ` ${/[.!?]$/.test(message) ? message : `${message}.`}`;
  const tag = code === "" ? "" : ` (${code})`;
  return {
    text: `Couldn't ${VERBS[action]} ${subject}${reason ? `: ${reason}.` : "."}${detail}${tag}`,
    error: true,
  };
}
