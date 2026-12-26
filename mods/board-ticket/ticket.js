// @ts-check
/**
 * The ticket dialog without the app (spec §3.1 Ticket dialog). Its rules
 * (the tabs, the form's fields and the change an edit makes, the engine's
 * validation problems, the dependency graph, the review rounds and
 * decisions, the pull request and its fix requests, the runs and their
 * actions, and the history lines) are shared with the web
 * board's Ticket page, so they live in `packages/core/ticket-dialog` and
 * reach the mod bundled in `lib/ticket-dialog.js`; this module re-exports
 * them. What is about the app only is here: the props, Esc, the Diff
 * button's app command, a tab opened twice and the live reload's filter.
 * `main.js` draws it. It imports only `lib/`, so it runs under `bun test`.
 */

import { TABS } from "./lib/ticket-dialog.js";
import { createProblems, EMPTY_TICKET, newTicketBody, newTicketSets } from "./lib/view-actions.js";

export {
  askedBy,
  asksFirst,
  buildPatch,
  CHECK_GLYPHS,
  CHOICE_FIELDS,
  CHOICES,
  changeSet,
  changesField,
  choiceLabel,
  commitOf,
  DECISION_NAMES,
  decisionLines,
  decisionMessage,
  decisionPath,
  decisionRequest,
  dependencyGraph,
  editsAfterSave,
  FIELD_NAMES,
  FIELD_TABS,
  fieldText,
  fieldValue,
  findingPlace,
  fixLines,
  historyPath,
  historyText,
  latestImplementationRun,
  markedTabs,
  NODE_GLYPHS,
  pendingEdits,
  problemsAfterEdit,
  pullRequestView,
  REQUEST_STATES,
  RUN_ACTION_LABELS,
  RUN_COLOURS,
  RUN_GLYPHS,
  restartedSets,
  reviewRounds,
  runActionDone,
  runActionFailed,
  runActionPath,
  runActionQuestion,
  runSetsText,
  runsNewestFirst,
  runTabActions,
  runTabOffer,
  runText,
  saveProblems,
  setAdds,
  setsChange,
  shortTime,
  TAB_NAMES,
  TABS,
  TEXT_FIELDS,
  ticketPath,
} from "./lib/ticket-dialog.js";
export { createProblems, EMPTY_TICKET, newTicketBody };

/** @typedef {import("./lib/ticket-dialog.js").TabId} TabId */
/** @typedef {import("./lib/ticket-dialog.js").Field} Field */
/** @typedef {import("./lib/ticket-dialog.js").GraphNode} GraphNode */
/** @typedef {import("./lib/ticket-dialog.js").ReviewRound} ReviewRound */
/** @typedef {import("./lib/ticket-dialog.js").StatusChange} StatusChange */
/** @typedef {import("./lib/ticket-dialog.js").DecisionKind} DecisionKind */
/** @typedef {import("./lib/ticket-dialog.js").Run} Run */
/** @typedef {import("./lib/ticket-dialog.js").RunAction} RunAction */
/** @typedef {import("./lib/ticket-dialog.js").RequestedSet} RequestedSet */
/** @typedef {import("./lib/ticket-dialog.js").TicketPermissionsView} TicketPermissionsView */
/** @typedef {import("./lib/ticket-dialog.js").PullRequestView} PullRequestView */
/** @typedef {import("./lib/ticket-dialog.js").FixLine} FixLine */

/**
 * The tab to open on: the `tab` prop when it names one (a toast's `details`,
 * `review` or `runs`, D54), else Details.
 *
 * @param {unknown} props
 * @returns {TabId}
 */
export function tabFromProps(props) {
  const tab = /** @type {{ tab?: unknown } | null | undefined} */ (props)?.tab;
  return typeof tab === "string" && /** @type {readonly string[]} */ (TABS).includes(tab)
    ? /** @type {TabId} */ (tab)
    : "details";
}

/**
 * What the props start instead of showing a ticket (§3.1): a new ticket
 * (`{ "new": true }`) or New from prompt (`{ "plan": true }`), for `project`
 * or for one picked in the view. Null with neither.
 *
 * @param {unknown} props
 * @returns {{ kind: "new" | "plan"; project: string | null } | null}
 */
export function startFromProps(props) {
  const p = /** @type {{ new?: unknown; plan?: unknown; project?: unknown } | null | undefined} */ (
    props
  );
  const kind = p?.new === true ? "new" : p?.plan === true ? "plan" : null;
  if (kind === null) return null;
  const project = typeof p?.project === "string" && p.project !== "" ? p.project : null;
  return { kind, project };
}

/** The tabs of a new ticket: it has no review, runs or history yet. */
export const NEW_TICKET_TABS = /** @type {const} */ (["details", "dependencies"]);

/**
 * The dialog's answer for a ticket that isn't there yet: an empty one, with
 * the permission sets it can ask for.
 *
 * @param {string | null} project
 * @param {{ sets: { name: string; description: string }[] } | undefined} permissions `GET /v1/permissions`.
 */
export function newTicketDetail(project, permissions) {
  return {
    ticket: EMPTY_TICKET,
    project,
    children: [],
    permissions: newTicketSets(permissions?.sets),
  };
}

/**
 * Why Create can't be sent yet, or null.
 *
 * @param {string | null} project
 * @param {Partial<Record<import("./lib/ticket-dialog.js").Field, string>>} edits
 */
export function createBlocker(project, edits) {
  if (project === null) return "Pick the project first";
  return (edits.title ?? "").trim() === "" ? "A new ticket needs a title" : null;
}

/**
 * The ticket's key from props, or null without one.
 *
 * @param {unknown} props
 * @returns {string | null}
 */
export function keyFromProps(props) {
  const key = /** @type {{ ticket?: unknown } | null | undefined} */ (props)?.ticket;
  return typeof key === "string" && key !== "" ? key : null;
}

// ── Esc ──────────────────────────────────────────────────────────────────────

/**
 * What Esc does in the dialog (§3.1): inside a field it only leaves the
 * field, so it never reaches the close; with unsaved edits it asks first
 * (and while asking, Esc again keeps editing); otherwise it closes.
 *
 * @param {{ inField: boolean; dirty: boolean; asking: boolean }} state
 * @returns {"leave-field" | "ask" | "keep-editing" | "close"}
 */
export function escapeAction({ inField, dirty, asking }) {
  if (inField) return "leave-field";
  if (asking) return "keep-editing";
  return dirty ? "ask" : "close";
}

// ── Review ───────────────────────────────────────────────────────────────────

/** @param {string} slug */
export const workflowPath = (slug) => `/v1/projects/${encodeURIComponent(slug)}/workflow`;

/**
 * Whether the ticket takes a decision (§8.4): it is in a `review` state of
 * its project's workflow (`GET /v1/projects/:slug/workflow`). Null until
 * the workflow is loaded. Elsewhere the engine refuses every decision, so
 * the Review tab doesn't offer the buttons.
 *
 * @param {{ workflow?: { states?: readonly { id: string; category: string }[] } } | null | undefined} view
 * @param {string | undefined} status The ticket's state.
 * @returns {boolean | null}
 */
export function takesDecision(view, status) {
  const states = view?.workflow?.states;
  if (!Array.isArray(states) || status === undefined) return null;
  return states.find((s) => s.id === status)?.category === "review";
}

/**
 * Whether the ticket is in an `active` state of its project's workflow:
 * only then can its latest implementation run be restarted or taken over
 * (§7.8), so the Runs tab offers only Cancel run otherwise. Null until the
 * workflow is loaded.
 *
 * @param {{ workflow?: { states?: readonly { id: string; category: string }[] } } | null | undefined} view
 * @param {string | undefined} status The ticket's state.
 * @returns {boolean | null}
 */
export function inActiveState(view, status) {
  const states = view?.workflow?.states;
  if (!Array.isArray(states) || status === undefined) return null;
  return states.find((s) => s.id === status)?.category === "active";
}

/**
 * What the Review tab shows below the rounds: the decision box (`null`)
 * while the ticket is in a review state, else why there is none: the
 * workflow is still loading or failed to, or the ticket is elsewhere.
 *
 * @param {{ workflow?: { states?: readonly { id: string; category: string }[] } } | null | undefined} view
 * @param {string | undefined} status The ticket's state.
 * @param {{ message: string } | null} [workflowError] Why the workflow didn't load.
 * @returns {string | null}
 */
export function decisionNotice(view, status, workflowError = null) {
  const open = takesDecision(view, status);
  if (open === true) return null;
  if (open === null) {
    return workflowError !== null
      ? `${workflowError.message}. Approve, Request changes and Cancel show once the project's workflow loads.`
      : "Loading the project's workflow…";
  }
  return `Approve, Request changes and Cancel apply while the ticket waits for a review; it is in ${status}.`;
}

/**
 * What a decision button does: Cancel asks first, as Esc does before it
 * drops edits. In the default workflow `cancelled` has no way out, and its
 * `cleanup` effect removes the ticket's worktrees. Clicked again while
 * asking, it is sent.
 *
 * @param {DecisionKind} kind
 * @param {boolean} confirming Whether the box is asking about Cancel.
 * @returns {"confirm" | "send"}
 */
export function decisionClick(kind, confirming) {
  return kind === "cancel" && !confirming ? "confirm" : "send";
}

/** What the box asks before Cancel is sent. */
export const CANCEL_QUESTION =
  "Cancel this ticket? It can't be undone in the default workflow, and its worktrees are removed.";

/**
 * An app command: `run(name, args)`.
 *
 * @typedef {{ name: string; args: Record<string, unknown> }} AppCommand
 */

/**
 * What the Review tab's Diff button does (§3.1): a terminal tab with
 * `git diff <base> <head>` in the ticket's worktree, the commits the round
 * read. The worktree is the review run's, else the ticket's latest
 * implementation run's. Herdr's Changes panel shows only uncommitted
 * changes, and agents commit their work, so the diff runs in a terminal.
 *
 * The tab opens in the space where the app shows the ticket's run
 * terminals (`board.ticket` label), which is on the worktree's machine;
 * without one, in the shown space, which works when the node is this
 * computer.
 *
 * @param {string} key
 * @param {Pick<ReviewRound, "run" | "base" | "head">} round
 * @param {readonly Run[]} runs The ticket's runs.
 * @param {{ terminals: readonly { address?: unknown; labels?: Record<string, string> | null }[]; panes: readonly { terminal: string | null; tab: string }[]; spaces: readonly { id: string; tabs: readonly { id: string }[] }[] }} app
 * @returns {{ ok: true; command: AppCommand } | { ok: false; reason: string }}
 */
export function diffCommand(key, round, runs, app) {
  const latest = [...runs]
    .filter((r) => r.kind === "implement" && r.worktree !== null)
    .sort((a, b) => (a.started_at < b.started_at ? 1 : -1))[0];
  const worktree = runs.find((r) => r.id === round.run)?.worktree ?? latest?.worktree ?? null;
  if (worktree === null) return { ok: false, reason: "No worktree of this ticket is known." };
  const argv = ["git", "diff", round.base, round.head];
  const name = `${key} diff`;
  const shown = new Set(
    app.terminals
      .filter((t) => t.labels?.["board.ticket"] === key && typeof t.address === "string")
      .map((t) => /** @type {string} */ (t.address)),
  );
  const tab = app.panes.find((p) => p.terminal !== null && shown.has(p.terminal))?.tab;
  const space =
    tab === undefined ? undefined : app.spaces.find((s) => s.tabs.some((t) => t.id === tab));
  if (space !== undefined) {
    return {
      ok: true,
      command: { name: "tab.new", args: { name, space: space.id, folder: worktree, argv } },
    };
  }
  return { ok: true, command: { name: "tab.new", args: { name, folder: worktree, argv } } };
}

// ── Tabs opened by toasts ────────────────────────────────────────────────────

/**
 * @typedef {{ id: string; name: string; active: boolean }} TabLike
 * @typedef {{ id: string; active: boolean; tabs: TabLike[] }} SpaceLike
 * @typedef {{ tab: string; mod?: string }} PaneLike
 */

/**
 * When a ticket view opens as a tab that duplicates one already open (a
 * toast clicked twice, or two toasts for one ticket): the tab to show
 * instead and the new one to close, else null (D54).
 *
 * A toast's action is a fixed app command (`tab.new`), so it can't look
 * for an open tab first; the new view does, as it starts. Its tab is the
 * shown space's active one (a new tab takes focus, and a tab's mods start
 * when it is first shown). The others are tabs in that space named after
 * the ticket with a pane of the ticket view's mod; the first of them is
 * kept. Tabs in other spaces are left alone, so closing the duplicate never
 * closes a space.
 *
 * @param {readonly SpaceLike[]} spaces
 * @param {readonly PaneLike[]} panes
 * @param {string} ticket
 * @param {string} mod The ticket view's mod (`board-ticket`).
 * @returns {{ keep: string; close: string } | null}
 */
export function duplicateTicketTab(spaces, panes, ticket, mod) {
  const space = spaces.find((s) => s.active);
  const mine = space?.tabs.find((t) => t.active);
  if (!space || !mine || mine.name !== ticket) return null;
  const withView = new Set(panes.filter((p) => p.mod === mod).map((p) => p.tab));
  if (!withView.has(mine.id)) return null;
  const other = space.tabs.find((t) => t.id !== mine.id && t.name === ticket && withView.has(t.id));
  return other ? { keep: other.id, close: mine.id } : null;
}

// ── Live reload ──────────────────────────────────────────────────────────────

/**
 * Which changes make the dialog reload the ticket and its history
 * (`affects` on their resources): every change before the ticket has
 * loaded, then the changes in its project. Its dependencies, dependents
 * and children are in the same project, so a change to one of them reloads
 * it too; changes elsewhere, and inbox changes (which carry no project),
 * don't.
 *
 * @param {() => { project: string } | undefined} loaded The loaded ticket, if any.
 * @returns {(change: import("./lib/contract.js").Change) => boolean}
 */
export function ticketViewAffects(loaded) {
  return (change) => {
    const detail = loaded();
    return detail === undefined || ("project" in change && change.project === detail.project);
  };
}

/**
 * Which changes make the dialog reload the ticket itself: those of
 * {@link ticketViewAffects}, and inbox changes, since the ticket's
 * `node_warning` (why its run waits for a node, §7.3) comes from the
 * inbox's notices.
 *
 * @param {() => { project: string } | undefined} loaded The loaded ticket, if any.
 * @returns {(change: import("./lib/contract.js").Change) => boolean}
 */
export function ticketDetailAffects(loaded) {
  const sameProject = ticketViewAffects(loaded);
  return (change) => change.kind === "inbox" || sameProject(change);
}
