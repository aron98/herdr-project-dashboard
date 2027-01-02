/**
 * Pausing and deleting projects (§7.1): what the engine keeps in
 * `runtime/paused.json` and `runtime/removals.json`, and the shapes the API
 * answers with (§13.3).
 */
import { z } from "zod";
import { DateTimeSchema, IdSchema, KeyPrefixSchema } from "./common.ts";

/** A pause as it is kept. */
export const PauseSchema = z.strictObject({
  /** Since when nothing starts. */
  at: DateTimeSchema,
  /** "End them now": agents of runs started up to then are ended, until none is left. */
  end_before: DateTimeSchema.optional(),
});
export type Pause = z.infer<typeof PauseSchema>;

/** `runtime/paused.json` (§5.1): the pause of everything, and of single projects by slug. */
export const PausesFileSchema = z.strictObject({
  all: PauseSchema.optional(),
  projects: z.record(IdSchema, PauseSchema).optional(),
});
export type PausesFile = z.infer<typeof PausesFileSchema>;

/** A project's pause as the views show it: since when, and whether everything is paused. */
export const ProjectPauseSchema = z.strictObject({ since: DateTimeSchema, all: z.boolean() });
export type ProjectPause = z.infer<typeof ProjectPauseSchema>;

/** A run whose agent is to end and hasn't yet, as its node can't be reached or it is starting. */
export const EndingRunSchema = z.strictObject({
  run: z.string(),
  ticket: z.string().nullable(),
  node: z.string(),
});
export type EndingRun = z.infer<typeof EndingRunSchema>;

/** What a pause or its end answers with (§13.3). */
export const PauseResultSchema = z.strictObject({
  /** The pause that holds now; `null` when things may start again. */
  paused: ProjectPauseSchema.nullable(),
  /** Runs still going on; after "end them now", those whose agent couldn't be ended yet. */
  running: z.array(EndingRunSchema),
});
export type PauseResult = z.infer<typeof PauseResultSchema>;

/** A run of a deleted project, as its clean-up needs it. */
export const RemovedRunSchema = z.strictObject({
  id: z.string().min(1),
  node: z.string().min(1),
  worktree: z.string().nullable(),
});
export type RemovedRun = z.infer<typeof RemovedRunSchema>;

/**
 * A deleted project whose terminals and worktrees aren't all gone yet, in
 * `runtime/removals.json` (§5.1): `removing` until its folder and records
 * are, which an engine that was stopped meanwhile goes on with.
 */
export const RemovalRecordSchema = z.strictObject({
  project: IdSchema,
  key_prefix: KeyPrefixSchema,
  at: DateTimeSchema,
  stage: z.enum(["removing", "cleaning"]),
  /** The data folder's last commit that has the project. */
  before: z.string(),
  runs: z.array(RemovedRunSchema),
});
export type RemovalRecord = z.infer<typeof RemovalRecordSchema>;

export const RemovalsFileSchema = z.array(RemovalRecordSchema);

/** `retired-keys.json` (§5.2): the highest ticket number each deleted project's prefix had. */
export const RetiredKeysSchema = z.record(KeyPrefixSchema, z.int().nonnegative());
export type RetiredKeys = z.infer<typeof RetiredKeysSchema>;

// ── What deleting a project would take away ───────────────────────────────────

/** A branch or worktree with work that isn't in the base branch. */
export const UnmergedWorkSchema = z.strictObject({
  node: z.string(),
  ticket: z.string().nullable(),
  branch: z.string().nullable(),
  /** Commits that aren't in the base branch; `null` when that couldn't be told. */
  commits: z.int().nonnegative().nullable(),
  /** Changes in its worktree that aren't committed: these go with the worktree. */
  uncommitted: z.int().nonnegative(),
  worktree: z.string().nullable(),
});
export type UnmergedWork = z.infer<typeof UnmergedWorkSchema>;

export const RemovalPullSchema = z.strictObject({
  ticket: z.string(),
  number: z.int().positive(),
  url: z.string(),
});

export const RemovalIssueSchema = z.strictObject({
  ticket: z.string(),
  issue: z.string(),
  url: z.string(),
});

/** `GET /v1/projects/:slug/removal` (§13.3): what a project holds. */
export const RemovalPreviewSchema = z.strictObject({
  project: IdSchema,
  name: z.string(),
  tickets: z.int().nonnegative(),
  /** Tickets that aren't done or cancelled. */
  open_tickets: z.int().nonnegative(),
  runs: z.array(
    z.strictObject({
      run: z.string(),
      kind: z.string(),
      ticket: z.string().nullable(),
      node: z.string(),
    }),
  ),
  chats: z.int().nonnegative(),
  schedules: z.int().nonnegative(),
  worktrees: z.array(z.strictObject({ node: z.string(), path: z.string() })),
  /** Work that isn't merged; its branches stay. */
  unmerged: z.array(UnmergedWorkSchema),
  issues: z.array(RemovalIssueSchema),
  pull_requests: z.array(RemovalPullSchema),
  /** Nodes that couldn't be looked at: what they hold isn't known. */
  unknown_nodes: z.array(z.string()),
  /** What the deletion names as seen; another one means this changed since. */
  seen: z.string(),
});
export type RemovalPreview = z.infer<typeof RemovalPreviewSchema>;

/** `DELETE /v1/projects/:slug` (§13.3): what was deleted, and how to put it back. */
export const RemovalResultSchema = z.strictObject({
  project: IdSchema,
  /** The data folder's last commit that has the project. */
  commit: z.string(),
  /** The command that puts its folder back. */
  restore: z.string(),
  /** Nodes whose terminals and worktrees are cleaned up once they can be reached. */
  waiting_nodes: z.array(z.string()),
  closed_pull_requests: z.array(RemovalPullSchema),
});
export type RemovalResult = z.infer<typeof RemovalResultSchema>;
