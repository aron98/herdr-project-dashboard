// @ts-check
/**
 * The draft view without the app (spec §9.1): a planning run's breakdown as
 * a tree with a checkbox per proposed ticket, whose titles, bodies and
 * dependencies the person edits, and whose permission sets they can drop,
 * before Accept (`POST /v1/drafts/:id/accept`
 * with the edited `tickets`) or Discard (`DELETE /v1/drafts/:id`). The
 * tree's rules are shared with the web board's Draft page, so they live in
 * `packages/core/ticket-dialog` and reach the mod bundled in
 * `lib/ticket-dialog.js`; this module re-exports them. What is about the app
 * only is here: the props, the view's resource and the live reload's filter.
 * `draft-panel.js` draws it. It imports only `lib/`, so it runs under
 * `bun test`.
 */

import { checkedCount } from "./lib/ticket-dialog.js";

export {
  acceptBody,
  acceptedText,
  acceptPath,
  checkedCount,
  DRAFT_FIELDS,
  dependencyNames,
  draftEdited,
  draftFieldText,
  draftPath,
  draftProblems,
  draftRows,
  draftSets,
  dropDraftSet,
  isChecked,
  parseRefs,
  problemTicket,
  setAllChecked,
  setDraftField,
  toggleChecked,
  updateTicket,
} from "./lib/ticket-dialog.js";

/** @typedef {import("./lib/ticket-dialog.js").Draft} Draft */
/** @typedef {import("./lib/ticket-dialog.js").DraftTicket} DraftTicket */
/** @typedef {import("./lib/ticket-dialog.js").DraftField} DraftField */
/** @typedef {import("./lib/ticket-dialog.js").DraftRow} DraftRow */

/**
 * The draft's id from props (`{ "draft": "2026-11-29-pulse" }`), or null.
 *
 * @param {unknown} props
 * @returns {string | null}
 */
export function draftFromProps(props) {
  const id = /** @type {{ draft?: unknown } | null | undefined} */ (props)?.draft;
  return typeof id === "string" && id !== "" ? id : null;
}

// ── The view ─────────────────────────────────────────────────────────────────

/**
 * Whether a failed load means the draft is gone (accepted or discarded
 * elsewhere): the engine answers 404.
 *
 * @param {unknown} error
 */
export function draftGone(error) {
  const status = /** @type {{ status?: unknown } | null} */ (error)?.status;
  return status === 404;
}

/**
 * What the view shows of its draft resource: `gone` once a load answers 404
 * (accepted or discarded elsewhere), even though the resource keeps the
 * draft it loaded before; `ready` with the stored draft; else `failed` or
 * `loading`.
 *
 * @param {{ data?: { draft: Draft } | undefined; error?: unknown }} resource
 * @param {string} id The draft the view is for.
 * @returns {{ kind: "gone" } | { kind: "ready"; draft: Draft } | { kind: "failed"; message: string } | { kind: "loading" }}
 */
export function draftViewState(resource, id) {
  const error = resource.error ?? null;
  if (error !== null && draftGone(error)) return { kind: "gone" };
  const draft = resource.data?.draft;
  if (draft !== undefined && draft.id === id) return { kind: "ready", draft };
  if (error !== null) {
    const message = /** @type {{ message?: unknown }} */ (error).message;
    return { kind: "failed", message: typeof message === "string" ? message : String(error) };
  }
  return { kind: "loading" };
}

/**
 * Which changes make the view reload the draft: the draft's own.
 *
 * @param {string} id
 * @returns {(change: import("./lib/contract.js").Change) => boolean}
 */
export function draftViewAffects(id) {
  return (change) => change.kind === "draft" && change.id === id;
}

/** The permission sets, with what each adds and which projects pre-approve it (§7.12). */
export const PERMISSIONS_PATH = "/v1/permissions";

/**
 * The engine's problems with the last Accept after the person drops a
 * permission set: those about the ticket's sets are gone with it.
 *
 * @param {ReadonlyMap<string, readonly string[]>} problems By ref, as `draftProblems` gives them.
 * @param {string} ref
 * @returns {Map<string, string[]>}
 */
export function draftProblemsAfterDrop(problems, ref) {
  const next = new Map([...problems].map(([r, list]) => [r, [...list]]));
  const left = (next.get(ref) ?? []).filter((text) => !text.startsWith("permissions"));
  if (left.length === 0) next.delete(ref);
  else next.set(ref, left);
  return next;
}

/**
 * The engine's problems with the last Accept after the person edits a
 * ticket's field: the problems about that field of that ticket are dropped
 * (the text they were about is gone); the others stay until the next Accept
 * or Revert.
 *
 * @param {ReadonlyMap<string, readonly string[]>} problems By ref, as `draftProblems` gives them.
 * @param {string} ref
 * @param {DraftField} field
 * @returns {Map<string, string[]>}
 */
export function draftProblemsAfterEdit(problems, ref, field) {
  const next = new Map([...problems].map(([r, list]) => [r, [...list]]));
  const own = next.get(ref);
  if (own === undefined) return next;
  const left = own.filter((text) => !text.startsWith(`${field}: `));
  if (left.length === 0) next.delete(ref);
  else next.set(ref, left);
  return next;
}

/**
 * The header's "N of M checked", or null: only while the draft is there to
 * accept, not once it is gone (accepted or discarded elsewhere) or finished
 * here.
 *
 * @param {ReturnType<typeof draftViewState>} view
 * @param {readonly DraftTicket[] | null} tickets The tree as the person edits it.
 * @param {boolean} finished Accepted or discarded in this view.
 * @returns {string | null}
 */
export function checkedText(view, tickets, finished) {
  if (view.kind !== "ready" || tickets === null || finished) return null;
  const { checked, total } = checkedCount(tickets);
  return `${checked} of ${total} checked`;
}
