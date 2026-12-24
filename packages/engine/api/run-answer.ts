/**
 * What a run token is answered (§13.2, §14.7): the one place every answer to
 * a run goes through, whichever route made it, errors included. An agent
 * doesn't read what someone outside `[sync] people` wrote on GitHub: neither
 * their comments (§14.4), nor the values left there or waiting (§14.5), nor
 * the body of an issue of theirs before the person accepted its ticket.
 */
import { awaitsAcceptance, withoutOutsideComments } from "@herdr-board/core";
import type { Store } from "../store/store.ts";

/** Inbox items that quote the issue's values: a refused change's text, and both sides of a conflict. */
const QUOTES_GITHUB = new Set<unknown>(["sync_conflict", "sync_refused"]);

/**
 * Whether the ticket `key` is an outsider's issue the person hasn't accepted;
 * `undefined` when there is no such ticket.
 */
export type AwaitsAcceptance = (key: string) => boolean | undefined;

/** {@link AwaitsAcceptance} as the store has its tickets now. */
export function acceptanceIn(store: Store): AwaitsAcceptance {
  return (key) => {
    const project = store.projectOfKey(key);
    const ticket = project && store.ticket(project.slug, key);
    return project && ticket ? awaitsAcceptance(ticket, project.workflow) : undefined;
  };
}

/** `response` as a run may read it. */
export async function answerForRun(
  response: Response,
  awaits?: AwaitsAcceptance,
): Promise<Response> {
  const text = await response.text();
  if (text === "") return new Response(null, response);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const isJson = headers.get("content-type")?.includes("json") === true;
  const body = isJson
    ? JSON.stringify(forRun(JSON.parse(text), awaits))
    : withoutOutsideComments(text);
  return new Response(body, { status: response.status, headers });
}

/** A JSON value without what someone outside `people` wrote. */
export function forRun(value: unknown, awaits?: AwaitsAcceptance): unknown {
  if (typeof value === "string") return withoutOutsideComments(value);
  if (Array.isArray(value)) {
    return value.filter((v) => !quotesGitHub(v)).map((v) => forRun(v, awaits));
  }
  if (!isObject(value)) return value;
  const { kind } = value;
  const own = isUnaccepted(value, awaits);
  // A ticket's detail has its body's checklist next to the ticket (§13.3).
  const nested = isObject(value.ticket) && isUnaccepted(value.ticket, awaits);
  return Object.fromEntries(
    Object.entries(value)
      // A ticket's `sync` has the issue's values, and a project's is of no use to an agent.
      .filter(([key]) => key !== "sync")
      // Why an issue is in triage names the labels the board took off it.
      .filter(([key]) => !(kind === "triage" && key === "reason"))
      .map(([key, v]) => {
        // Empty as a ticket without a text has them, so clients still read it.
        if (own && key === "body") return [key, ""];
        if ((own || nested) && key === "criteria") return [key, null];
        return [key, forRun(v, awaits)];
      }),
  );
}

/**
 * Whether `value` is a ticket whose body waits for the person (§14.7). One
 * the board can't look up (any more) goes by its own mark.
 */
function isUnaccepted(value: Record<string, unknown>, awaits?: AwaitsAcceptance): boolean {
  const known = typeof value.key === "string" ? awaits?.(value.key) : undefined;
  return known ?? value.from_outside === true;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function quotesGitHub(value: unknown): boolean {
  return isObject(value) && QUOTES_GITHUB.has(value.kind);
}
