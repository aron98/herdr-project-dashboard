/** Shared helpers for the store tests. */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Subprocess } from "bun";

/** A temporary folder, removed by the returned cleanup. */
export async function tempDir(): Promise<string> {
  return mkdtemp(join(tmpdir(), "herdr-board-store-"));
}

export async function removeDir(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}

/** Starts `bun <script> ...args` and resolves once it printed a line. */
export async function spawnUntilLine(
  script: string,
  args: string[],
): Promise<{ child: Subprocess<"ignore", "pipe", "inherit">; line: string }> {
  const child = Bun.spawn([process.execPath, script, ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  while (!text.includes("\n")) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value);
  }
  reader.releaseLock();
  return { child, line: text.split("\n")[0] ?? "" };
}
