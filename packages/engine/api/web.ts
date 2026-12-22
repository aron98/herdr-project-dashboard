/**
 * Serves the web board (§3.4) at `/`: the built files held in memory, with a
 * strict Content-Security-Policy that allows only the board's own scripts and
 * styles (§15). The files are public, since the sign-in page must load before
 * the person has a session; everything they show comes from `/v1`, which
 * needs a token (§13.2).
 */
import { ASSETS_DIR, INDEX, VERSION_META, type WebBundle } from "@herdr-board/web/bundle";
import { ApiError, errorResponse, notFound } from "./errors.ts";
import { ENGINE_VERSION } from "./version.ts";

/**
 * The board's own origin only; no inline scripts or styles, no plug-ins, no
 * framing. `connect-src 'self'` covers the API and its WebSockets on the same
 * host and port.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

/** Headers on every web board response. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  "Content-Security-Policy": CONTENT_SECURITY_POLICY,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
};

interface Prepared {
  type: string;
  body: Uint8Array;
  gzip: Uint8Array;
  /** The plain body's tag; the gzipped one is a different representation, with `-gz`. */
  etag: string;
  gzipEtag: string;
  immutable: boolean;
}

/** Answers web board requests: everything outside `/v1`. */
export type WebHandler = (request: Request, url: URL) => Response;

/**
 * The handler for a built bundle. `/` and app paths (no file extension) get
 * `index.html`, so a page's address can be reloaded or shared; `assets/…` get
 * the hashed files, cached for good. Files are compressed once, here, and sent
 * gzipped to browsers that accept it. `index.html` carries the engine's
 * `version` in a `<meta name="board-version">`, so a page left open across an
 * update knows which version it came from (§4.6).
 */
export function webHandler(bundle: WebBundle, version: string = ENGINE_VERSION): WebHandler {
  const files = new Map<string, Prepared>();
  for (const [path, file] of Object.entries(bundle.files)) {
    const text = path === INDEX ? withVersion(file.body, version) : file.body;
    const body = new TextEncoder().encode(text);
    const hash = new Bun.CryptoHasher("sha256").update(body).digest("hex").slice(0, 32);
    files.set(path, {
      type: file.type,
      body,
      gzip: Bun.gzipSync(body),
      etag: `"${hash}"`,
      gzipEtag: `"${hash}-gz"`,
      immutable: path.startsWith(`${ASSETS_DIR}/`),
    });
  }
  const index = files.get(INDEX);
  if (!index) throw new Error(`the web bundle has no ${INDEX}`);
  return (request, url) => {
    try {
      if (request.method !== "GET" && request.method !== "HEAD") {
        throw new ApiError(405, "method_not_allowed", `${request.method} isn't allowed here`, {
          allowed: ["GET", "HEAD"],
        });
      }
      const path = decodePath(url.pathname);
      const file = files.get(path) ?? (isAppPath(path) ? index : undefined);
      if (!file) throw notFound(`no such file: ${url.pathname}`);
      return respond(request, file);
    } catch (error) {
      // Anything else is a bug: the server reports it, and adds these headers
      // to its 500 too.
      if (!(error instanceof ApiError)) throw error;
      return withSecurityHeaders(errorResponse(error));
    }
  };
}

/** `html` with a `<meta name="board-version">` naming `version`, in its head if it has one. */
export function withVersion(html: string, version: string): string {
  const meta = `<meta name="${VERSION_META}" content="${escapeAttribute(version)}">`;
  const head = html.indexOf("</head>");
  return head === -1 ? `${meta}${html}` : `${html.slice(0, head)}${meta}\n${html.slice(head)}`;
}

function escapeAttribute(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
}

/** `response` with the web board's security headers: errors carry them as pages do. */
export function withSecurityHeaders(response: Response): Response {
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) {
    response.headers.set(name, value);
  }
  return response;
}

/** The path without its leading slash; `/` is `index.html`. */
function decodePath(pathname: string): string {
  const path = pathname.replace(/^\/+/, "");
  if (path === "") return INDEX;
  try {
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** A page of the app rather than a file: outside `assets/`, without an extension. */
function isAppPath(path: string): boolean {
  if (path.startsWith(`${ASSETS_DIR}/`)) return false;
  const last = path.slice(path.lastIndexOf("/") + 1);
  return !last.includes(".");
}

function respond(request: Request, file: Prepared): Response {
  const headers = new Headers(SECURITY_HEADERS);
  const gzip = acceptsGzip(request);
  const etag = gzip ? file.gzipEtag : file.etag;
  headers.set("Content-Type", file.type);
  headers.set("ETag", etag);
  headers.set("Vary", "Accept-Encoding");
  headers.set("Cache-Control", file.immutable ? "public, max-age=31536000, immutable" : "no-cache");
  if (matchesEtag(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  const body = gzip ? file.gzip : file.body;
  if (gzip) headers.set("Content-Encoding", "gzip");
  headers.set("Content-Length", String(body.byteLength));
  return new Response(request.method === "HEAD" ? null : body, { headers });
}

/** Whether `If-None-Match` names `etag` (a list of tags, weak or strong, or `*`). */
function matchesEtag(header: string | null, etag: string): boolean {
  if (header === null) return false;
  return header.split(",").some((tag) => {
    const t = tag.trim();
    return t === "*" || t === etag || t === `W/${etag}`;
  });
}

function acceptsGzip(request: Request): boolean {
  const accept = request.headers.get("accept-encoding") ?? "";
  return accept.split(",").some((part) => {
    const [name, ...params] = part.trim().split(";");
    if (name?.trim().toLowerCase() !== "gzip") return false;
    return !params.some((p) => /^\s*q=0(\.0*)?\s*$/.test(p));
  });
}
