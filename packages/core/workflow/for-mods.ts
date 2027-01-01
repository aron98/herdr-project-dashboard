/**
 * The workflow editor's model as the `board-workflow` mod gets it (§3.1):
 * `mods/build.ts` bundles this file, with what it imports, into the mod's
 * `lib/workflow-editor.js`, since mods can't import from outside their folder.
 */
export * from "./editor.ts";
export * from "./file-problems.ts";
export * from "./geometry.ts";
export * from "./layout.ts";
export { validateWorkflow } from "./load.ts";
