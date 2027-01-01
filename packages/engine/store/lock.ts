/**
 * The engine lock (§5.6): `runtime/engine.lock`. The engine is the only writer
 * of the data folder, so a second engine on the same folder refuses to start.
 *
 * The lock is an advisory `flock` on the file, taken through Bun's FFI. The
 * operating system releases it when the process ends, however it ends, so a
 * crashed engine never leaves a stale lock behind. The file stays in place and
 * records who holds it, for the error message.
 */
import { dlopen, FFIType, read } from "bun:ffi";
import { closeSync, constants, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { hostname, constants as os } from "node:os";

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
  /** {@link EngineLock.id}; missing in the record of an engine from before it. */
  id?: string;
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
  /**
   * Random, made each time the lock is taken, and written into the lock file.
   * The engine sends it as `Board-Engine-Id` (§13.2), so an engine that
   * answers somewhere can be told to be the one that holds this folder (§4.7).
   */
  readonly id: string;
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

/** `flock` and the calling thread's `errno`, from the C library. */
export interface Libc {
  flock(fd: number, operation: number): number;
  errno(): number;
}

/** The C libraries to try, in order: glibc, then musl (Alpine), or the system library on macOS. */
export function libcCandidates(platform: NodeJS.Platform = process.platform): string[] {
  if (platform === "darwin") return ["libSystem.B.dylib"];
  return ["libc.so.6", "libc.musl-x86_64.so.1", "libc.musl-aarch64.so.1"];
}

/** Opens one C library. Throws if it can't be loaded or lacks the symbols. */
export function openLibc(name: string, platform: NodeJS.Platform = process.platform): Libc {
  // glibc and musl both export `__errno_location`; macOS calls it `__error`.
  const errnoSymbol = platform === "darwin" ? "__error" : "__errno_location";
  const lib = dlopen(name, {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    [errnoSymbol]: { args: [], returns: FFIType.ptr },
  });
  const errnoLocation = lib.symbols[errnoSymbol];
  if (!errnoLocation) throw new Error(`${name} has no ${errnoSymbol}`);
  return {
    flock: (fd, operation) => lib.symbols.flock(fd, operation),
    errno: () => {
      const pointer = errnoLocation();
      return pointer ? read.i32(pointer) : 0;
    },
  };
}

/**
 * Loads the first C library of `candidates` that opens. Throws an
 * {@link EngineLockError} naming each one tried, and why, if none does.
 */
export function loadLibc(
  path: string,
  candidates: readonly string[] = libcCandidates(),
  open: (name: string) => Libc = openLibc,
): Libc {
  const failures: string[] = [];
  for (const name of candidates) {
    try {
      return open(name);
    } catch (error) {
      failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new EngineLockError(
    path,
    `no C library with flock could be loaded on ${process.platform}-${process.arch} ` +
      `(tried ${failures.join("; ")})`,
  );
}

/** A readable name for an errno value, such as `EACCES`. */
export function errnoName(errno: number): string {
  const name = Object.entries(os.errno).find(([, value]) => value === errno)?.[0];
  return name ? `${name}, errno ${errno}` : `errno ${errno}`;
}

let libc: Libc | undefined;

/**
 * Takes the lock at `path` (creating the file if needed) or throws
 * {@link EngineLockedError} if another process, or another open in this one,
 * holds it.
 */
export function acquireEngineLock(path: string, options: { libc?: Libc } = {}): EngineLock {
  if (!options.libc && !libc) libc = loadLibc(path);
  const lib = options.libc ?? (libc as Libc);
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o644);
  // Read errno straight after flock, before anything else can change it.
  const failed = lib.flock(fd, LOCK_EX | LOCK_NB) !== 0;
  const errno = failed ? lib.errno() : 0;
  if (failed) {
    closeSync(fd);
    if (errno === EWOULDBLOCK) throw new EngineLockedError(path, readHolder(path));
    throw new EngineLockError(path, `flock failed (${errnoName(errno)})`);
  }
  const id = crypto.randomUUID();
  const holder: LockHolder = {
    pid: process.pid,
    host: hostname(),
    since: new Date().toISOString(),
    id,
  };
  ftruncateSync(fd, 0);
  writeSync(fd, `${JSON.stringify(holder)}\n`, 0);

  let held = true;
  return {
    path,
    id,
    release() {
      if (!held) return;
      held = false;
      lib.flock(fd, LOCK_UN);
      closeSync(fd);
    },
  };
}

/**
 * Whether a process holds the lock at `path`, without taking it for longer
 * than the test and without writing the file (its holder record stays the
 * engine's). A missing file is not held.
 */
export function isEngineLocked(path: string, options: { libc?: Libc } = {}): boolean {
  if (!options.libc && !libc) libc = loadLibc(path);
  const lib = options.libc ?? (libc as Libc);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  try {
    const failed = lib.flock(fd, LOCK_EX | LOCK_NB) !== 0;
    const errno = failed ? lib.errno() : 0;
    if (!failed) {
      lib.flock(fd, LOCK_UN);
      return false;
    }
    if (errno === EWOULDBLOCK) return true;
    throw new EngineLockError(path, `flock failed (${errnoName(errno)})`);
  } finally {
    closeSync(fd);
  }
}

function readHolder(path: string): LockHolder | undefined {
  try {
    return parseLockHolder(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
}

/**
 * Who took the lock last, from the lock file's text; `undefined` for one that
 * is being written right now, or isn't ours. The record stays when the engine
 * ends, so it doesn't say that one runs.
 */
export function parseLockHolder(text: string): LockHolder | undefined {
  try {
    const value = JSON.parse(text) as Partial<LockHolder>;
    if (typeof value.pid === "number" && typeof value.host === "string") {
      return {
        pid: value.pid,
        host: value.host,
        since: String(value.since ?? ""),
        ...(typeof value.id === "string" ? { id: value.id } : {}),
      };
    }
  } catch {
    // Not JSON.
  }
  return undefined;
}
