/** I/O around the core: store, API, runtime, dispatch. */
import { PACKAGE_NAME as CORE } from "@herdr-board/core";

export const PACKAGE_NAME = "@herdr-board/engine";
export const DEPENDS_ON: readonly string[] = [CORE];

export * from "./api/index.ts";
export * from "./dispatch/index.ts";
export * from "./forge/github/index.ts";
export * from "./nodes/index.ts";
export * from "./runtime/index.ts";
export * from "./schedule/index.ts";
export { settingsVersion } from "./settings/patch.ts";
export * from "./store/index.ts";
export * from "./sync/index.ts";
export * from "./update/index.ts";
export * from "./views/index.ts";
