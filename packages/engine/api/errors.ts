/**
 * API errors (§13.3): `{ "error": { "code", "message", "details" } }` with a
 * suitable HTTP status. Handlers throw an {@link ApiError}; the server turns it,
 * and any other error, into that shape.
 */

/** The body of every error response. */
export interface ErrorBody {
  error: {
    code: string;
    message: string;
    details?: Record<string, unknown>;
  };
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
  }

  toBody(): ErrorBody {
    return {
      error: {
        code: this.code,
        message: this.message,
        ...(this.details !== undefined ? { details: this.details } : {}),
      },
    };
  }
}

export function unauthorized(message = "a valid bearer token is required"): ApiError {
  return new ApiError(401, "unauthorized", message);
}

export function forbidden(
  message: string,
  code = "forbidden",
  details?: Record<string, unknown>,
): ApiError {
  return new ApiError(403, code, message, details);
}

export function notFound(message = "not found", details?: Record<string, unknown>): ApiError {
  return new ApiError(404, "not_found", message, details);
}

export function methodNotAllowed(method: string, allowed: readonly string[]): ApiError {
  return new ApiError(405, "method_not_allowed", `${method} is not allowed here`, {
    allowed: [...allowed],
  });
}

export function badRequest(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): ApiError {
  return new ApiError(400, code, message, details);
}

/** A JSON response. */
export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return Response.json(body, { status, headers });
}

/** The response for an error: its own status for an {@link ApiError}, otherwise 500. */
export function errorResponse(error: unknown): Response {
  if (error instanceof ApiError) {
    const headers: Record<string, string> = {};
    if (error.status === 401) headers["WWW-Authenticate"] = 'Bearer realm="herdr-board"';
    if (error.status === 405 && Array.isArray(error.details?.allowed)) {
      headers.Allow = (error.details.allowed as string[]).join(", ");
    }
    return json(error.toBody(), error.status, headers);
  }
  return json({ error: { code: "internal", message: "internal error" } } satisfies ErrorBody, 500);
}

/**
 * Reads a request's JSON body, for handlers. A body that isn't JSON is a 400
 * `invalid_json`.
 */
export async function readJson(request: Request): Promise<unknown> {
  const text = await request.text();
  try {
    return JSON.parse(text);
  } catch {
    throw badRequest("invalid_json", "the request body is not valid JSON");
  }
}
