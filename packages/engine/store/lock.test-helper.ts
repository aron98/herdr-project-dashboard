/** Child process for the lock tests: opens a store on a folder and holds it until killed. */
import { Store } from "./store.ts";

const [dataDir] = process.argv.slice(2);
if (!dataDir) throw new Error("usage: lock.test-helper.ts <data folder>");
try {
  await Store.open({ dataDir });
  process.stdout.write("locked\n");
  setInterval(() => {}, 60_000);
} catch (error) {
  process.stdout.write(`refused: ${(error as Error).name}\n`);
  process.exit(3);
}
