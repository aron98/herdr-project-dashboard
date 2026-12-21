/**
 * Child process for the SIGHUP test in `main.test.ts`: runs `board-engine`
 * as `main` does, with a fake runtime (tests never run the real `hc`) and the
 * home folder given, until a signal stops it.
 */
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { main } from "./main.ts";

const [home] = process.argv.slice(2);
if (!home) throw new Error("usage: main.test-helper.ts <home folder>");
process.exit(
  await main([], {
    home,
    bind: "127.0.0.1:0",
    runtime: (topology) => new FakeRuntime({ topology }),
    // Tests never call the real GitHub (AGENTS.md).
    update: false,
  }),
);
