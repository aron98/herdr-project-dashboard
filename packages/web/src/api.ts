/**
 * Requests to the engine's API (§13.3) from the page. The session cookie
 * goes with each one by itself (§13.2); a `401` means the session ended.
 * Each names the page's contract (§4.6).
 */
import { CONTRACT_HEADERS } from "./version.ts";

/** A request the engine refused, or that didn't reach it (`status` 0). */
export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    /** The error's `details`, such as an `invalid_ticket`'s `problems` (§13.3). */
    readonly details: Record<string, unknown> | undefined = undefined,
  ) {
    super(message);
    this.name = "ApiFailure";
  }

  get signedOut(): boolean {
    return this.status === 401;
  }
}

/** `GET` (or another method) on the API; resolves with the JSON answer. */
export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  let response: Response;
  try {
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(CONTRACT_HEADERS)) headers.set(name, value);
    response = await fetch(path, { credentials: "same-origin", ...init, headers });
  } catch {
    throw new ApiFailure(0, "unreachable", "The engine can't be reached.");
  }
  if (response.ok) return (await response.json()) as T;
  let code = "http_error";
  let message = `The engine answered ${response.status}.`;
  let details: Record<string, unknown> | undefined;
  try {
    const body = (await response.json()) as {
      error?: { code?: string; message?: string; details?: Record<string, unknown> };
    };
    if (body.error?.code) code = body.error.code;
    if (body.error?.message) message = sentence(body.error.message);
    if (typeof body.error?.details === "object" && body.error.details !== null) {
      details = body.error.details;
    }
  } catch {
    // Not the API's error format.
  }
  throw new ApiFailure(response.status, code, message, details);
}

/** A `POST`, with a JSON body when one is given. */
export function post<T>(path: string, body?: unknown): Promise<T> {
  if (body === undefined) return api<T>(path, { method: "POST" });
  return api<T>(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

/** A request with a JSON body (`POST`, `PATCH`…). */
export function send<T>(method: string, path: string, body?: unknown): Promise<T> {
  return api<T>(path, {
    method,
    ...(body !== undefined && {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
}

function sentence(message: string): string {
  const text = `${message[0]?.toUpperCase() ?? ""}${message.slice(1)}`;
  return /[.!?]$/.test(text) ? text : `${text}.`;
}
