/**
 * The human token and the web board's sessions (§13.2). The web board's
 * sign-in page posts the human token to `POST /v1/session`; the engine
 * answers with a session cookie, and requests with it count as the human
 * token. `board token rotate` replaces the token and ends every session.
 *
 * Sessions are kept by a key derived from the cookie and the human token
 * (HMAC-SHA256), never by the cookie itself, so the sessions file holds
 * nothing a browser could present, and a token replaced by hand while the
 * engine was stopped ends every session too.
 */
import { createHmac, randomBytes } from "node:crypto";
import { chmod, readFile, stat } from "node:fs/promises";
import { writeFileAtomic } from "../store/atomic.ts";
import { isNotFound } from "../store/keys.ts";
import { forbidden } from "./errors.ts";
import { generateToken, TOKEN_FILE_MODE, tokensEqual } from "./token.ts";

/** The sessions file, next to the token file: `~/.config/herdr-board/sessions.json`. */
export const SESSIONS_FILE = "sessions.json";

/** How long a session lasts: 30 days (§13.2). */
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * The session cookie's name over plain HTTP, before its port
 * ({@link sessionCookieName}).
 */
export const SESSION_COOKIE = "board_session";

/**
 * Its name over HTTPS, before its port. The `__Host-` prefix makes browsers
 * insist on `Secure`, `Path=/` and no `Domain`, so no other host can set it.
 */
export const SECURE_SESSION_COOKIE = "__Host-board_session";

/** What ended: one session (signed out), or every session and token (rotated). */
export type AuthEnd = { kind: "session"; session: string } | { kind: "all" };

export interface HumanAuthOptions {
  /** The human token. */
  token: string;
  /** Where `rotate` writes the new token; without it, the token can't be rotated. */
  tokenFile?: string;
  /** Where sessions are kept across restarts (mode `0600`); in memory only without it. */
  sessionsFile?: string;
  /** The clock; the real one when left out. */
  now?: () => Date;
}

/** A new session: the cookie's value and when it ends. */
export interface NewSession {
  cookie: string;
  expiresAt: Date;
}

/** The sessions file: each session's key and when it ends. */
interface SessionsFile {
  sessions: { key: string; expires_at: string }[];
}

/** The human token, which can be rotated, and the web sessions it allows. */
export class HumanAuth {
  private token: string;
  private readonly tokenFile: string | undefined;
  private readonly sessionsFile: string | undefined;
  private readonly now: () => Date;
  /** Session key → when it ends (ms since the epoch). */
  private readonly sessions = new Map<string, number>();
  private readonly listeners = new Set<(end: AuthEnd) => void>();
  /** Writes of the token and sessions files, one at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: HumanAuthOptions) {
    this.token = options.token;
    this.tokenFile = options.tokenFile;
    this.sessionsFile = options.sessionsFile;
    this.now = options.now ?? (() => new Date());
  }

  /** A `HumanAuth` with the sessions kept in `sessionsFile`, if there is one. */
  static async open(options: HumanAuthOptions): Promise<HumanAuth> {
    const auth = new HumanAuth(options);
    await auth.load();
    return auth;
  }

  /** The human token as it is now, for the engine's own health check (§4.6). */
  get current(): string {
    return this.token;
  }

  /** Whether `presented` is the human token (in constant time). */
  isHumanToken(presented: string): boolean {
    return tokensEqual(presented, this.token);
  }

  /** Whether `rotate` can be used: the engine knows its token file. */
  get canRotate(): boolean {
    return this.tokenFile !== undefined;
  }

  /** The key of the session a cookie names, if that session is current. */
  session(cookie: string): string | undefined {
    const key = this.key(cookie);
    return this.isCurrent(key) ? key : undefined;
  }

  /** Whether the session with this key is current: not signed out, rotated away or expired. */
  isCurrent(key: string): boolean {
    const expires = this.sessions.get(key);
    if (expires === undefined) return false;
    if (expires > this.now().getTime()) return true;
    this.sessions.delete(key);
    return false;
  }

  /** Starts a session for the human token; `undefined` for any other token. */
  async signIn(token: string): Promise<NewSession | undefined> {
    if (!this.isHumanToken(token)) return undefined;
    const cookie = randomBytes(32).toString("base64url");
    const expires = this.now().getTime() + SESSION_TTL_MS;
    this.prune();
    this.sessions.set(this.key(cookie), expires);
    await this.save();
    return { cookie, expiresAt: new Date(expires) };
  }

  /** Ends one session (sign-out); its open WebSockets are closed. */
  async signOut(key: string): Promise<void> {
    if (!this.sessions.delete(key)) return;
    this.emit({ kind: "session", session: key });
    await this.save();
  }

  /**
   * Replaces the human token (`board token rotate`): writes a new one to the
   * token file, then ends every session and every socket that used the old
   * token. Resolves with the new token.
   */
  rotate(): Promise<string> {
    const tokenFile = this.tokenFile;
    if (tokenFile === undefined) {
      return Promise.reject(new Error("the engine has no token file to rotate"));
    }
    const run = this.queue.then(async () => {
      const token = generateToken();
      // The file first: if it can't be written, the old token stays valid.
      await writeFileAtomic(tokenFile, `${token}\n`, TOKEN_FILE_MODE);
      this.token = token;
      this.sessions.clear();
      this.emit({ kind: "all" });
      await this.writeSessions();
      return token;
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Calls `listener` when a session or every session ends; returns how to stop. */
  onEnd(listener: (end: AuthEnd) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The key a session is kept under, bound to the current token. */
  private key(cookie: string): string {
    return createHmac("sha256", this.token).update(cookie).digest("hex");
  }

  private emit(end: AuthEnd): void {
    for (const listener of this.listeners) listener(end);
  }

  private prune(): void {
    const now = this.now().getTime();
    for (const [key, expires] of this.sessions) if (expires <= now) this.sessions.delete(key);
  }

  /** Reads the sessions file. A missing or unreadable one is no sessions: people sign in again. */
  private async load(): Promise<void> {
    const path = this.sessionsFile;
    if (path === undefined) return;
    let text: string;
    try {
      text = await readFile(path, "utf8");
      if (((await stat(path)).mode & 0o077) !== 0) await chmod(path, TOKEN_FILE_MODE);
    } catch (error) {
      if (isNotFound(error)) return;
      throw error;
    }
    let file: Partial<SessionsFile>;
    try {
      file = JSON.parse(text) as Partial<SessionsFile>;
    } catch {
      return;
    }
    if (!Array.isArray(file.sessions)) return;
    const now = this.now().getTime();
    for (const entry of file.sessions) {
      if (typeof entry?.key !== "string" || typeof entry.expires_at !== "string") continue;
      const expires = Date.parse(entry.expires_at);
      if (Number.isFinite(expires) && expires > now) this.sessions.set(entry.key, expires);
    }
  }

  private save(): Promise<void> {
    const run = this.queue.then(() => this.writeSessions());
    this.queue = run.catch(() => {});
    return run;
  }

  private async writeSessions(): Promise<void> {
    if (this.sessionsFile === undefined) return;
    this.prune();
    const file: SessionsFile = {
      sessions: [...this.sessions].map(([key, expires]) => ({
        key,
        expires_at: new Date(expires).toISOString(),
      })),
    };
    await writeFileAtomic(this.sessionsFile, `${JSON.stringify(file, null, 2)}\n`, TOKEN_FILE_MODE);
  }
}

/**
 * The session cookie's name for requests to `url`: `__Host-` prefixed over
 * HTTPS, and ending in the port, as `board_session_7317`. Browsers keep
 * cookies by host, not by port, so two engines on one host would otherwise
 * replace each other's cookie and sign each other out.
 */
export function sessionCookieName(url: URL): string {
  const secure = url.protocol === "https:";
  const port = url.port !== "" ? url.port : secure ? "443" : "80";
  return `${secure ? SECURE_SESSION_COOKIE : SESSION_COOKIE}_${port}`;
}

/** The session cookie's value in a request to `url`, if it has one. */
export function sessionCookie(request: Request, url: URL): string | undefined {
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  const name = sessionCookieName(url);
  for (const part of header.split(";")) {
    const at = part.indexOf("=");
    if (at < 0) continue;
    if (part.slice(0, at).trim() !== name) continue;
    const value = part.slice(at + 1).trim();
    if (value !== "") return value;
  }
  return undefined;
}

/**
 * `Set-Cookie` for a new session (§13.2): `HttpOnly`, `SameSite=Strict`,
 * `Secure` over HTTPS, kept by the browser as long as the session lasts.
 */
export function setSessionCookie(session: NewSession, url: URL): string {
  return cookieHeader(url, session.cookie, SESSION_TTL_MS / 1000);
}

/**
 * `Set-Cookie` headers that remove the session cookie (sign-out): its name,
 * and the name it had before it ended in the port, which a browser may still
 * keep (D84).
 */
export function clearSessionCookies(url: URL): string[] {
  const old = url.protocol === "https:" ? SECURE_SESSION_COOKIE : SESSION_COOKIE;
  return [cookieHeader(url, "", 0), cookieHeader(url, "", 0, old)];
}

function cookieHeader(
  url: URL,
  value: string,
  maxAge: number,
  name = sessionCookieName(url),
): string {
  const parts = [`${name}=${value}`, "Path=/", `Max-Age=${maxAge}`, "HttpOnly", "SameSite=Strict"];
  if (url.protocol === "https:") parts.push("Secure");
  return parts.join("; ");
}

/**
 * The address a request was sent to, as the browser sees it (§13.2): the
 * request's URL, or, when its `Host` is that of `webUrl` (`web_url`, the web
 * board's address behind an HTTPS proxy such as `tailscale serve`), the same
 * path on that origin. Only `Host` is read: a page can't choose it, and
 * `X-Forwarded-*` and Tailscale's headers are ignored.
 */
export function requestUrl(request: Request, webUrl?: URL): URL {
  const url = new URL(request.url);
  if (webUrl === undefined) return url;
  // As written in the header: `request.url` is `http:`, so it drops a port 80
  // and keeps a 443, the other way round from an HTTPS origin.
  const host = request.headers.get("host") ?? url.host;
  let sentTo: URL;
  try {
    sentTo = new URL(`https://${host}`);
  } catch {
    return url;
  }
  return sentTo.host === webUrl.host
    ? new URL(`${webUrl.origin}${url.pathname}${url.search}`)
    : url;
}

/**
 * Whether a request comes from the engine's own origin: its `Origin` header
 * is the scheme, host and port the request was sent to. Browsers set
 * `Origin` themselves; pages can't change it.
 */
export function fromOwnOrigin(request: Request, url: URL): boolean {
  return request.headers.get("origin") === url.origin;
}

/** Refuses a request that doesn't come from the engine's own origin (§13.2). */
export function requireOwnOrigin(request: Request, url: URL): void {
  if (fromOwnOrigin(request, url)) return;
  throw forbidden(
    "requests with a session cookie must come from the web board's own origin",
    "origin_refused",
    { origin: request.headers.get("origin"), expected: url.origin },
  );
}
