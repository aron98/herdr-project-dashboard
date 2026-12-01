/**
 * The human token (§13.2): generated at the engine's first start and written
 * to `~/.config/herdr-board/token` with mode `0600`. Requests send it as
 * `Authorization: Bearer <token>`.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, link, mkdir, open, readFile, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { isNotFound } from "../store/keys.ts";

/** Mode of the token file: readable and writable by its owner only. */
export const TOKEN_FILE_MODE = 0o600;

/** `~/.config/herdr-board/token`. */
export function defaultTokenFile(): string {
  return join(homedir(), ".config", "herdr-board", "token");
}

/** A new random token: 32 bytes, base64url. */
export function generateToken(): string {
  return randomBytes(32).toString("base64url");
}

export class TokenFileError extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(`${path}: ${message}`);
    this.name = "TokenFileError";
  }
}

/**
 * Reads the human token, creating the file if it doesn't exist. A file that
 * others can read or write has its mode tightened to `0600`. An empty token
 * file is an error, not replaced: clients may be waiting for its token.
 */
export async function loadOrCreateHumanToken(path: string = defaultTokenFile()): Promise<string> {
  const existing = await readToken(path);
  if (existing !== undefined) return existing;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const token = generateToken();
  if (await createExclusive(path, `${token}\n`)) return token;
  // Another process created it first; use theirs.
  const theirs = await readToken(path);
  if (theirs === undefined) throw new TokenFileError(path, "the token file vanished");
  return theirs;
}

async function readToken(path: string): Promise<string | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  if (((await stat(path)).mode & 0o077) !== 0) await chmod(path, TOKEN_FILE_MODE);
  const token = text.trim();
  if (token === "" || /\s/.test(token)) {
    throw new TokenFileError(
      path,
      "the token file must hold one token (`board token rotate` replaces it)",
    );
  }
  return token;
}

/**
 * Writes a complete file at `path` only if none exists: the token goes into a
 * temporary file with mode `0600`, which is then hard-linked to `path`. Returns
 * false if `path` already exists.
 */
async function createExclusive(path: string, data: string): Promise<boolean> {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    const file = await open(temp, "wx", TOKEN_FILE_MODE);
    try {
      await file.chmod(TOKEN_FILE_MODE); // the umask may have narrowed it, never widened
      await file.writeFile(data);
      await file.sync();
    } finally {
      await file.close();
    }
    try {
      await link(temp, path);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    }
  } finally {
    await rm(temp, { force: true });
  }
}

/** Compares a presented token with the expected one in constant time. */
export function tokensEqual(presented: string, expected: string): boolean {
  const a = Buffer.from(presented, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    timingSafeEqual(b, b);
    return false;
  }
  return timingSafeEqual(a, b);
}

/** The token of an `Authorization: Bearer <token>` header, if there is one. */
export function bearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  if (!header) return undefined;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return match?.[1];
}
