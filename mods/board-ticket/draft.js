// @ts-check
/**
 * The draft view without the app (spec §9.1): a planning run's breakdown as
 * a tree with a checkbox per proposed ticket, whose titles, bodies and
 * dependencies the person edits before Accept (`POST /v1/drafts/:id/accept`
 * with the edited `tickets`) or Discard (`DELETE /v1/drafts/:id`). The
 * tree's rules are shared with the web board's Draft page, so they live in
 * `packages/core/ticket-dialog` and reach the mod bundled in
 * `lib/ticket-dialog.js`; this module re-exports them. What is about the app
 * only is here: the props, the view's resource and the live reload's filter.
 * `draft-panel.js` draws it. It imports only `lib/`, so it runs under
 * `bun test`.
 */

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
