/**
 * Runtime settings that keep the engine's memory under N5's budget (spec
 * §16, D77). Bun reads them from the environment only when the process
 * starts, so the engine applies them by replacing itself (`execve`: the same
 * process id, terminal and output) once, before it loads anything else.
 *
 * - `BUN_JSC_useFTLJIT=0`: JavaScriptCore stops at its DFG tier. The FTL
 *   tier's compiled code and compile-time memory were a third of the
 *   engine's peak above its resting size at 5,000 tickets, on Linux most of
 *   all; the read endpoints answer as fast without it.
 * - `MIMALLOC_PURGE_DELAY=0`: the native allocator hands freed pages back to
 *   the system at once instead of after a delay.
 *
 * A variable already set, to any value, is left as it is.
 *
 * This module must not import anything: `bin.ts` and the benchmark's engine
 * process load it before the engine.
 */

export const MEMORY_SETTINGS: Readonly<Record<string, string>> = {
  BUN_JSC_useFTLJIT: "0",
  MIMALLOC_PURGE_DELAY: "0",
};

/** The environment to restart with, or `undefined` when every setting is already set. */
export function environmentWithSettings(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string> | undefined {
  const missing = Object.entries(MEMORY_SETTINGS).filter(([name]) => env[name] === undefined);
  if (missing.length === 0) return undefined;
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) {
    if (value !== undefined) result[name] = value;
  }
  for (const [name, value] of missing) result[name] = value;
  return result;
}

/** What this process was started with, as it needs to start again. */
export interface ProcessStart {
  /** `Bun.main`: the entry script, or `/$bunfs/…` in a compiled binary. */
  main: string;
  argv: readonly string[];
  execArgv: readonly string[];
}

/**
 * The arguments that start the same program again, after the program itself.
 * A compiled binary is its own program, so only its arguments follow; under
 * `bun`, Bun's own flags and the script come first.
 */
export function restartArguments(start: ProcessStart): string[] {
  if (start.main.startsWith("/$bunfs/")) return start.argv.slice(2);
  return [...start.execArgv, ...start.argv.slice(1)];
}

/**
 * Restarts this process with {@link MEMORY_SETTINGS} unless it already has
 * them. Returns only when it doesn't restart: the settings are set, or the
 * runtime can't replace the process (the engine then runs without them).
 */
export function applyMemorySettings(): void {
  const env = environmentWithSettings(process.env);
  if (env === undefined || typeof process.execve !== "function") return;
  const args = restartArguments({
    main: Bun.main,
    argv: process.argv,
    execArgv: process.execArgv,
  });
  try {
    process.execve(process.execPath, [process.execPath, ...args], env);
  } catch {
    // Run on without the settings; the engine works the same, with more memory.
  }
}
