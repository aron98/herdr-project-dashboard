/** The engine's version (§4.6). */
import packageJson from "../package.json" with { type: "json" };

/** Set by `bun build --define` when the binary is compiled (`packages/engine/build.ts`). */
declare const BOARD_ENGINE_VERSION: string | undefined;

/** The engine's version: the release's, in a compiled binary; the package's from source. */
export const ENGINE_VERSION: string =
  typeof BOARD_ENGINE_VERSION === "string" ? BOARD_ENGINE_VERSION : packageJson.version;
