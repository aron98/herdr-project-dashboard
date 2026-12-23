/**
 * What a run token is answered (§13.2, §14.7): the one place every answer to
 * a run goes through, whichever route made it, errors included. An agent
 * doesn't read what someone outside `[sync] people` wrote on GitHub: neither
 * their comments (§14.4) nor the values left there or waiting (§14.5).
 */
import { withoutOutsideComments } from "@herdr-board/core";

/** Inbox items that quote the issue's values: a refused change's text, and both sides of a conflict. */
const QUOTES_GITHUB = new Set<unknown>(["sync_conflict", "sync_refused"]);

/** `response` as a run may read it. */
export async function answerForRun(response: Response): Promise<Response> {
  const text = await response.text();
  if (text === "") return new Response(null, response);
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  const isJson = headers.get("content-type")?.includes("json") === true;
  const body = isJson ? JSON.stringify(forRun(JSON.parse(text))) : withoutOutsideComments(text);
  return new Response(body, { status: response.status, headers });
}

/** A JSON value without what someone outside `people` wrote. */
export function forRun(value: unknown): unknown {
  if (typeof value === "string") return withoutOutsideComments(value);
  if (Array.isArray(value)) return value.filter((v) => !quotesGitHub(v)).map(forRun);
  if (typeof value !== "object" || value === null) return value;
  const { kind } = value as { kind?: unknown };
  return Object.fromEntries(
    Object.entries(value)
      // A ticket's `sync` has the issue's values, and a project's is of no use to an agent.
      .filter(([key]) => key !== "sync")
      // Why an issue is in triage names the labels the board took off it.
      .filter(([key]) => !(kind === "triage" && key === "reason"))
      .map(([key, v]) => [key, forRun(v)]),
  );
}

function quotesGitHub(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    QUOTES_GITHUB.has((value as { kind?: unknown }).kind)
  );
}
