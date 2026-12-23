/**
 * The six operations the `board-bridge` sidecar forwards to the engine
 * (spec §7.9): everything else is refused. Each is the engine's own route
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

export type Operation =
  | "submit"
  | "review_submit"
  | "ticket_new"
  | "draft_submit"
  | "ticket_show"
  | "permissions_request";

export interface Route {
  operation: Operation;
  method: "GET" | "POST";
  /** The path's segments: literals, or a pattern for one segment. */
  segments: readonly (string | RegExp)[];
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
];

export interface Match {
  operation: Operation;
  /** The path as matched, to forward to the engine unchanged. */
  path: string;
  /** The values of the pattern segments, in order. */
  params: string[];
}

/**
 * The operation a request is, or `null`. The path must be exactly one of
 * {@link ROUTES}: no trailing slash, no empty, dot or percent-encoded
 * segments, and the method must be the route's.
 */
export function matchRoute(method: string, path: string): Match | null {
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
    if (matches) return { operation: route.operation, path, params };
  }
  return null;
}
