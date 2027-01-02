/** Whether this `board` is a compiled binary, which has no checkout to read files from. */
import type { CliContext } from "./context.ts";

/**
 * Whether this process is a compiled Bun binary: its modules are then in
 * Bun's embedded file system (`/$bunfs/…`, or `B:/~BUN/…` on Windows), and
 * `process.execPath` is that binary, not Bun.
 */
export function runningCompiled(): boolean {
  const path = import.meta.path.replaceAll("\\", "/");
  return path.startsWith("/$bunfs/") || path.includes("/~BUN/");
}

/** {@link runningCompiled}, unless a test pretends. */
export function isCompiled(context: CliContext): boolean {
  return context.compiled ?? runningCompiled();
}
