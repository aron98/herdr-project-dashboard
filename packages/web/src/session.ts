/**
 * The web board's session (§13.2): the sign-in page posts the human token to
 * `POST /v1/session`, and the engine answers with an `HttpOnly` cookie, so
 * the page never keeps the token. Every request is same-origin, so the
 * browser sends the cookie, and `Origin`, by itself. Each names the page's
 * contract (§4.6).
 */
import { CONTRACT_HEADERS } from "./version.ts";

/** Whether the browser has a session, or why that can't be told. */
export type SessionState = "signed-in" | "signed-out" | { error: string };

/** Asks the engine whether the cookie (if any) is a current session. */
export async function checkSession(): Promise<SessionState> {
  try {
    const response = await fetch("/v1/health", {
      credentials: "same-origin",
      headers: CONTRACT_HEADERS,
    });
    if (response.ok) return "signed-in";
    if (response.status === 401) return "signed-out";
    return { error: `The engine answered ${response.status}.` };
  } catch {
    return { error: "The engine can't be reached." };
  }
}

/** Signs in with the human token; resolves with why not if it fails. */
export async function signIn(token: string): Promise<string | undefined> {
  let response: Response;
  try {
    response = await fetch("/v1/session", {
      method: "POST",
      credentials: "same-origin",
      headers: { ...CONTRACT_HEADERS, "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
  } catch {
    return "The engine can't be reached.";
  }
  if (response.ok) return undefined;
  if (response.status === 401) return "That isn't the human token.";
  return await errorMessage(response);
}

/** Signs out: the engine ends the session and removes the cookie. */
export async function signOut(): Promise<void> {
  await fetch("/v1/session", {
    method: "DELETE",
    credentials: "same-origin",
    headers: CONTRACT_HEADERS,
  });
}

async function errorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    if (body.error?.message)
      return `${body.error.message[0]?.toUpperCase()}${body.error.message.slice(1)}.`;
  } catch {
    // Not the API's error format.
  }
  return `The engine answered ${response.status}.`;
}
