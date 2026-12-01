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
import { hostname } from "node:os";

const LOCK_EX = 2;
const LOCK_NB = 4;
const LOCK_UN = 8;
/** `EWOULDBLOCK`: the lock is held by someone else. */
const EWOULDBLOCK = process.platform === "darwin" ? 35 : 11;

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

let libc: ReturnType<typeof openLibc> | undefined;

function openLibc() {
  const darwin = process.platform === "darwin";
  const errnoSymbol = darwin ? "__error" : "__errno_location";
  const lib = dlopen(darwin ? "libSystem.B.dylib" : "libc.so.6", {
    flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    [errnoSymbol]: { args: [], returns: FFIType.ptr },
  });
  return {
    flock: (fd: number, operation: number) => lib.symbols.flock(fd, operation),
    errno: () => {
      const pointer = lib.symbols[errnoSymbol]?.();
      return pointer ? read.i32(pointer) : 0;
    },
  };
}

/**
 * Takes the lock at `path` (creating the file if needed) or throws
 * {@link EngineLockedError} if another process, or another open in this one,
 * holds it.
 */
export function acquireEngineLock(path: string): EngineLock {
  libc ??= openLibc();
  const fd = openSync(path, constants.O_RDWR | constants.O_CREAT, 0o644);
  if (libc.flock(fd, LOCK_EX | LOCK_NB) !== 0) {
    const errno = libc.errno();
    closeSync(fd);
    if (errno !== EWOULDBLOCK) throw new Error(`can't lock ${path}: flock failed (errno ${errno})`);
    throw new EngineLockedError(path, readHolder(path));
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
      libc?.flock(fd, LOCK_UN);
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
