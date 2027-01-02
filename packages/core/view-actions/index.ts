/**
 * What the views need to start things the CLI starts (spec §3.1, §13.4): a
 * new ticket, a planning run, a new project, pausing and
 * deleting one, the schedules and the issue sync. The rules of
 * each form (its fields, what is sent, where the engine's problems show) are
 * here, shared by the web board and the mods, which get this file bundled as
 * `lib/view-actions.js` (`mods/build.ts`).
 */
export * from "./new-project.ts";
export * from "./new-ticket.ts";
export * from "./plan.ts";
export * from "./projects.ts";
export * from "./schedules.ts";
export * from "./sync.ts";
