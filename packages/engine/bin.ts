/**
 * `board-engine`'s program: applies the engine's memory settings (N5,
 * `memory-settings.ts`), which restarts the process once with them, and only
 * then loads the engine (`main.ts`), so the restart costs no more than this
 * file. `bun build --compile` compiles this file (`build.ts`).
 */
import { applyMemorySettings } from "./memory-settings.ts";

applyMemorySettings();
const { main } = await import("./main.ts");
process.exit(await main(process.argv.slice(2)));
