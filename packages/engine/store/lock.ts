/**
 * The engine lock (§5.6): `runtime/engine.lock`. The engine is the only writer
 * of the data folder, so a second engine on the same folder refuses to start.
 *
 * The lock is an advisory `flock` on the file, taken through a small C helper
 * that Bun's FFI compiles at start-up; it returns `flock`'s errno from the same
 * native call, and names no libc (it works on glibc, musl and macOS). The operating system releases the lock when the
 * process ends, however it ends, so a crashed engine never leaves a stale lock
 * behind. The file stays in place and records who holds it, for the error
 * message.
 */
import { cc } from "bun:ffi";
import {
  closeSync,
  constants,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { hostname, constants as os, tmpdir } from "node:os";
import { join } from "node:path";

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
/** `EWOULDBLOCK`: the lock is held by someone else. */
const EWOULDBLOCK = os.errno.EWOULDBLOCK ?? os.errno.EAGAIN;

/** Who holds the lock, as written into the lock file. */
export interface LockHolder {
  pid: number;
  host: string;
  since: string;
}

/** Thrown when another engine holds the lock. */
export class EngineLockedError extends Error {
  constructor(
    readonly path: string,
    readonly holder: LockHolder | undefined,
  ) {
    const who = holder ? ` (pid ${holder.pid} on ${holder.host}, since ${holder.since})` : "";
    super(`another engine is using this data folder: ${path} is locked${who}`);
    this.name = "EngineLockedError";
  }
}

export interface EngineLock {
  readonly path: string;
  /** Releases the lock. Calling it again does nothing. */
  release(): void;
}

/** Thrown when the lock can't be taken for a reason other than another engine. */
export class EngineLockError extends Error {
  constructor(
    readonly path: string,
    message: string,
    options?: ErrorOptions,
  ) {
    super(`can't take the engine lock ${path}: ${message}`, options);
    this.name = "EngineLockError";
  }
}

/** `flock(fd, operation)`: 0 on success, otherwise the errno it set. */
export type Flock = (fd: number, operation: number) => number;

/**
 * `flock(2)`, returning errno from the same call so nothing can change it in
 * between. Symbols resolve from the running process, so no libc is named.
 */
const FLOCK_SOURCE = `
extern int flock(int fd, int operation);
#ifdef __APPLE__
extern int *__error(void);
#define LAST_ERRNO (*__error())
#else
extern int *__errno_location(void);
#define LAST_ERRNO (*__errno_location())
#endif
int board_flock(int fd, int operation) { return flock(fd, operation) == 0 ? 0 : LAST_ERRNO; }
`;

let flock: Flock | undefined;

/**
 * Builds the native `flock` helper. The compiler reads its source from a real
 * file, which a compiled binary's embedded files are not, so it is written to
 * a private temporary folder first. Exported for tests.
 */
export function compileFlock(compile: typeof cc = cc, tempRoot: string = tmpdir()): Flock {
  const dir = mkdtempSync(join(tempRoot, "herdr-board-flock-"));
  try {
    const source = join(dir, "flock.c");
    writeFileSync(source, FLOCK_SOURCE, { mode: 0o600 });
    const { symbols } = compile({
      source,
      symbols: { board_flock: { args: ["i32", "i32"], returns: "i32" } },
    });
    return (fd, operation) => symbols.board_flock(fd, operation) as number;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function loadFlock(path: string, compile?: typeof cc): Flock {
  if (flock && !compile) return flock;
  try {
    const loaded = compileFlock(compile);
    if (!compile) flock = loaded;
    return loaded;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new EngineLockError(
      path,
      `the native flock helper couldn't be loaded on ${process.platform}-${process.arch} (${reason})`,
      { cause: error },
    );
  }
}

/** A readable name for an errno value, such as `EACCES`. */
export function errnoName(errno: number): string {
  const name = Object.entries(os.errno).find(([, value]) => value === errno)?.[0];
  return name ? `${name}, errno ${errno}` : `errno ${errno}`;
}

/**
 * Takes the lock at `path` (creating the file if needed) or throws
 * {@link EngineLockedError} if another process, or another open in this one,
 * holds it.
 */
export function acquireEngineLock(path: string, options: { compile?: typeof cc } = {}): EngineLock {
  const lock = loadFlock(path, options.compile);
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o644);
  const errno = lock(fd, LOCK_EX | LOCK_NB);
  if (errno !== 0) {
    closeSync(fd);
    if (errno === EWOULDBLOCK) throw new EngineLockedError(path, readHolder(path));
    throw new EngineLockError(path, `flock failed (${errnoName(errno)})`);
  }
  const holder: LockHolder = {
    pid: process.pid,
    host: hostname(),
    since: new Date().toISOString(),
  };
  ftruncateSync(fd, 0);
  writeSync(fd, `${JSON.stringify(holder)}\n`, 0);

  let held = true;
  return {
    path,
    release() {
      if (!held) return;
      held = false;
      lock(fd, LOCK_UN);
      closeSync(fd);
    },
  };
}

function readHolder(path: string): LockHolder | undefined {
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as Partial<LockHolder>;
    if (typeof value.pid === "number" && typeof value.host === "string") {
      return { pid: value.pid, host: value.host, since: String(value.since ?? "") };
    }
  } catch {
    // Being written right now, or not ours: say only that it is locked.
  }
  return undefined;
}
