/**
 * Whether this engine can read a file of the data folder (§5.1), judged by
 * its text and name alone: what a rollback asks before it carries a file back that
 * was written while a newer engine ran (`rollback.ts`, spec §4.6).
 */
import { posix } from "node:path";
import {
  DecisionSchema,
  DraftSchema,
  FixRequestSchema,
  parseProjectConfig,
  parseSchedule,
  parseTicket,
  parseWorkflowFile,
  ReviewSchema,
} from "@herdr-board/core";
import {
  DRAFTS_DIR,
  KEY_COUNTER_FILE,
  PROJECT_FILE,
  REVIEWS_DIR,
  SCHEDULES_DIR,
  TICKETS_DIR,
  WORKFLOW_FILE,
} from "./layout.ts";
import { DECISION_FILE, FIX_FILE, ROUND_FILE } from "./records.ts";

/**
 * What the engine reads in a project's folder: the file's place there, and
 * whether a text is one. `name` is the file's, without its extension: a
 * ticket's key and a schedule's id must be the same.
 */
const READERS: readonly { path: RegExp; reads: (text: string, name: string) => boolean }[] = [
  { path: at(PROJECT_FILE), reads: (text) => parseProjectConfig(text).ok },
  { path: at(WORKFLOW_FILE), reads: (text) => parseWorkflowFile(text, "project").ok },
  { path: at(KEY_COUNTER_FILE), reads: (text) => /^(0|[1-9]\d*)$/.test(text.trim()) },
  { path: at(TICKETS_DIR, /[^/]+\.md/), reads: (text, name) => isTicket(text, name) },
  { path: at(SCHEDULES_DIR, /[^/]+\.md/), reads: (text, name) => isSchedule(text, name) },
  { path: at(DRAFTS_DIR, /[^/]+\.json/), reads: json(DraftSchema) },
  { path: at(REVIEWS_DIR, /[^/]+/, named(ROUND_FILE)), reads: json(ReviewSchema) },
  { path: at(REVIEWS_DIR, /[^/]+/, named(DECISION_FILE)), reads: json(DecisionSchema) },
  { path: at(REVIEWS_DIR, /[^/]+/, named(FIX_FILE)), reads: json(FixRequestSchema) },
];

/**
 * Whether this engine can read `text` as the file at `path` (relative to the
 * data folder, `/` separators). A file the engine never reads is no problem
 * to it, whatever it holds.
 */
export function canRead(path: string, text: string): boolean {
  const reader = READERS.find((r) => r.path.test(path));
  return reader === undefined || reader.reads(text, posix.basename(path, posix.extname(path)));
}

function isTicket(text: string, name: string): boolean {
  const parsed = parseTicket(text);
  return parsed.ok && parsed.value.key === name;
}

function isSchedule(text: string, name: string): boolean {
  const parsed = parseSchedule(text);
  return parsed.ok && parsed.value.id === name;
}

/** The path of a file in a project's folder, each part a name or a pattern. */
function at(...parts: (string | RegExp)[]): RegExp {
  const sources = parts.map((part) =>
    typeof part === "string" ? part.replaceAll(".", "\\.") : part.source,
  );
  return new RegExp(`^projects/[^/]+/${sources.join("/")}$`);
}

/** A whole-name pattern (`^…$`) as a part of a path. */
function named(pattern: RegExp): RegExp {
  return new RegExp(pattern.source.replace(/^\^|\$$/g, ""));
}

function json(schema: { safeParse(value: unknown): { success: boolean } }) {
  return (text: string): boolean => {
    try {
      return schema.safeParse(JSON.parse(text)).success;
    } catch {
      return false;
    }
  };
}
