/**
 * Child process for atomic.test.ts: writes ever new versions of one file with
 * writeFileAtomic until it is killed. Each version is large and carries its own
 * length, so a half-written file is easy to spot.
 */
import { writeFileAtomic } from "./atomic.ts";

const [target, size] = process.argv.slice(2);
if (!target) throw new Error("usage: atomic.test-helper.ts <file> [size]");
const pad = "x".repeat(Number(size ?? 256 * 1024));

for (let version = 1; ; version++) {
  const body = JSON.stringify({ version, pad });
  await writeFileAtomic(target, `${body.length}\n${body}`);
  if (version === 1) process.stdout.write("ready\n");
}
