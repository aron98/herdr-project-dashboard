/**
 * The operations the `board-bridge` sidecar forwards to the engine (spec
 * §7.9): six for any run, and those of a project chat (§9.3). Everything
 * else is refused here, and what a run's token can't do by the engine
 * (§13.2): another run than a chat gets nothing from the chat's. Each is the engine's own route
 * (§13.3), so the sidecar is a filter in front of the API, not a second API.
 *
 * This folder is an omac skill and must work on its own once copied
 * (omac runs it from a snapshot), so it imports nothing from the packages;
 * `routes.test.ts` checks the patterns against `@herdr-board/core`.
 */

/** A ticket key, as `TICKET_KEY_PATTERN` in packages/core/model/common.ts. */
export const TICKET_KEY = /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/;
/** A project slug, as `ID_PATTERN` in packages/core/model/common.ts. */
export const PROJECT_SLUG = /^[a-z0-9][a-z0-9_-]*$/;

/** A chat's id, as `CHAT_ID_PATTERN` in packages/core/model/chat.ts. */
export const CHAT_ID = /^c_[0-9a-f]{12}$/;
/** A draft's id: a date and words. */
const DRAFT_ID = /^[0-9]{4}-[0-9]{2}-[0-9]{2}-[a-z0-9-]+$/;

export type Operation =
  | "submit"
  | "review_submit"
  | "ticket_new"
  | "draft_submit"
  | "ticket_show"
  | "permissions_request"
  | "chat_reply"
  | "project_show"
  | "board_show"
  | "ticket_list"
  | "workflow_show"
  | "schedule_list"
  | "schedule_show"
  | "ticket_runs"
  | "ticket_history"
  | "ticket_transitions"
  | "inbox"
  | "draft_show";

export interface Route {
  operation: Operation;
  method: "GET" | "POST";
  /** The path's segments: literals, or a pattern for one segment. */
  segments: readonly (string | RegExp)[];
  /** The query parameters it takes; none by default. */
  query?: readonly string[];
}

export const ROUTES: readonly Route[] = [
  { operation: "submit", method: "POST", segments: ["v1", "tickets", TICKET_KEY, "submit"] },
  {
    operation: "review_submit",
    method: "POST",
    segments: ["v1", "tickets", TICKET_KEY, "reviews"],
  },
  {
    operation: "ticket_new",
    method: "POST",
    segments: ["v1", "projects", PROJECT_SLUG, "tickets"],
  },
  { operation: "draft_submit", method: "POST", segments: ["v1", "drafts"] },
  { operation: "ticket_show", method: "GET", segments: ["v1", "tickets", TICKET_KEY] },
  {
    operation: "permissions_request",
    method: "POST",
    segments: ["v1", "tickets", TICKET_KEY, "permissions", "request"],
  },
  // A project chat's (§9.3).
  { operation: "chat_reply", method: "POST", segments: ["v1", "chats", CHAT_ID, "replies"] },
  { operation: "project_show", method: "GET", segments: ["v1", "projects", PROJECT_SLUG] },
  { operation: "board_show", method: "GET", segments: ["v1", "projects", PROJECT_SLUG, "board"] },
  {
    operation: "ticket_list",
    method: "GET",
    segments: ["v1", "projects", PROJECT_SLUG, "tickets"],
    query: ["status", "type", "q"],
  },
  {
    operation: "workflow_show",
    method: "GET",
    segments: ["v1", "projects", PROJECT_SLUG, "workflow"],
  },
  {
    operation: "schedule_list",
    method: "GET",
    segments: ["v1", "projects", PROJECT_SLUG, "schedules"],
  },
  {
    operation: "schedule_show",
    method: "GET",
    segments: ["v1", "projects", PROJECT_SLUG, "schedules", PROJECT_SLUG],
  },
  { operation: "ticket_runs", method: "GET", segments: ["v1", "tickets", TICKET_KEY, "runs"] },
  {
    operation: "ticket_history",
    method: "GET",
    segments: ["v1", "tickets", TICKET_KEY, "history"],
  },
  {
    operation: "ticket_transitions",
    method: "GET",
    segments: ["v1", "tickets", TICKET_KEY, "transitions"],
  },
  { operation: "inbox", method: "GET", segments: ["v1", "inbox"], query: ["project"] },
  { operation: "draft_show", method: "GET", segments: ["v1", "drafts", DRAFT_ID] },
];

export interface Match {
  operation: Operation;
  /** The path as matched, with its query, to forward to the engine. */
  path: string;
  /** The values of the pattern segments, in order. */
  params: string[];
}

/**
 * The operation a request is, or `null`. The path must be exactly one of
 * {@link ROUTES}: no trailing slash, no empty, dot or percent-encoded
 * segments, and the method must be the route's. Of `query`, only what the
 * route takes goes on; the inbox needs its `project`.
 */
export function matchRoute(
  method: string,
  path: string,
  query: URLSearchParams = new URLSearchParams(),
): Match | null {
  if (!path.startsWith("/")) return null;
  const parts = path.slice(1).split("/");
  for (const route of ROUTES) {
    if (route.method !== method || route.segments.length !== parts.length) continue;
    const params: string[] = [];
    const matches = route.segments.every((segment, i) => {
      const part = parts[i] as string;
      if (typeof segment === "string") return part === segment;
      if (!segment.test(part)) return false;
      params.push(part);
      return true;
    });
    if (!matches) continue;
    const kept = new URLSearchParams(
      [...query].filter(([name]) => route.query?.includes(name) ?? false),
    );
    if (route.operation === "inbox" && !PROJECT_SLUG.test(kept.get("project") ?? "")) return null;
    const search = kept.size > 0 ? `?${kept}` : "";
    return { operation: route.operation, path: `${path}${search}`, params };
  }
  return null;
}
