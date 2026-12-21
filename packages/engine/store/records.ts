/**
 * Records the engine reads besides tickets and schedules (§5.1): review rounds,
 * human decisions and drafts in each project's folder, and the run records and inbox file in
 * `runtime/`. A file or line that can't be used is skipped and reported
 * (§5.6); it never stops the engine.
 */
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  type Decision,
  DecisionSchema,
  type Draft,
  DraftSchema,
  type EnteredFile,
  EnteredFileSchema,
  type FixRequest,
  FixRequestSchema,
  type InboxFile,
  InboxFileSchema,
  type Review,
  ReviewSchema,
  type Run,
  RunSchema,
} from "@herdr-board/core";
import { isTempFile } from "./atomic.ts";
import { isNotFound } from "./keys.ts";
import type { DataFolder } from "./layout.ts";
import type { StoreProblem } from "./load.ts";

type Report = (problem: StoreProblem) => void;

/** What the loaders need of a zod schema. */
interface Schema<T> {
  safeParse(value: unknown):
    | { success: true; data: T }
    | {
        success: false;
        error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] };
      };
}

/** `round-<n>.json`, a review round's file name (§5.4). */
export const ROUND_FILE = /^round-([1-9][0-9]*)\.json$/;

/** A project's review rounds (§5.4), from `reviews/<KEY>/round-<n>.json`. */
export async function loadReviews(
  folder: DataFolder,
  slug: string,
  report: Report,
): Promise<Review[]> {
  const reviews: Review[] = [];
  const keys = (await entries(folder.reviews(slug))).filter((e) => e.isDirectory());
  for (const key of keys.map((e) => e.name).sort()) {
    const dir = folder.ticketReviews(slug, key);
    for (const name of (await entries(dir)).filter((e) => e.isFile()).map((e) => e.name)) {
      const round = ROUND_FILE.exec(name);
      if (!round) continue;
      const path = join(dir, name);
      const review = await readJsonFile(folder, path, ReviewSchema, report);
      if (!review) continue;
      if (review.ticket !== key || review.round !== Number(round[1])) {
        report({
          path: relative(folder.root, path),
          message: `a review file is reviews/<KEY>/round-<n>.json for its ticket and round (${review.ticket}, ${review.round})`,
        });
        continue;
      }
      reviews.push(review);
    }
  }
  return reviews.sort((a, b) =>
    a.ticket < b.ticket ? -1 : a.ticket > b.ticket ? 1 : a.round - b.round,
  );
}

/** `decision-<n>.json`, a human decision's file name (§5.4, §8.4). */
export const DECISION_FILE = /^decision-([1-9][0-9]*)\.json$/;

/** A project's human decisions (§5.4, §8.4), from `reviews/<KEY>/decision-<n>.json`. */
export function loadDecisions(
  folder: DataFolder,
  slug: string,
  report: Report,
): Promise<Decision[]> {
  return loadNumbered(folder, slug, DECISION_FILE, DecisionSchema, "decision", report);
}

/** `fix-<n>.json`, a fix request's file name (§5.4, §8.5). */
export const FIX_FILE = /^fix-([1-9][0-9]*)\.json$/;

/** A project's fix requests (§5.4, §8.5), from `reviews/<KEY>/fix-<n>.json`. */
export function loadFixRequests(
  folder: DataFolder,
  slug: string,
  report: Report,
): Promise<FixRequest[]> {
  return loadNumbered(folder, slug, FIX_FILE, FixRequestSchema, "fix", report);
}

/** Records numbered per ticket, `reviews/<KEY>/<name>-<n>.json`, by ticket and number. */
async function loadNumbered<T extends { ticket: string; number: number }>(
  folder: DataFolder,
  slug: string,
  pattern: RegExp,
  schema: Schema<T>,
  name: string,
  report: Report,
): Promise<T[]> {
  const records: T[] = [];
  const keys = (await entries(folder.reviews(slug))).filter((e) => e.isDirectory());
  for (const key of keys.map((e) => e.name).sort()) {
    const dir = folder.ticketReviews(slug, key);
    for (const file of (await entries(dir)).filter((e) => e.isFile()).map((e) => e.name)) {
      const number = pattern.exec(file);
      if (!number) continue;
      const path = join(dir, file);
      const record = await readJsonFile(folder, path, schema, report);
      if (!record) continue;
      if (record.ticket !== key || record.number !== Number(number[1])) {
        report({
          path: relative(folder.root, path),
          message: `a ${name} file is reviews/<KEY>/${name}-<n>.json for its ticket and number (${record.ticket}, ${record.number})`,
        });
        continue;
      }
      records.push(record);
    }
  }
  return records.sort(byTicketAndNumber);
}

/** Decisions (or fix requests) by ticket, then number. */
export function byTicketAndNumber(
  a: { ticket: string; number: number },
  b: { ticket: string; number: number },
): number {
  return a.ticket < b.ticket ? -1 : a.ticket > b.ticket ? 1 : a.number - b.number;
}

/** A project's drafts (§9.1), from `drafts/<id>.json`. */
export async function loadDrafts(
  folder: DataFolder,
  slug: string,
  report: Report,
): Promise<Draft[]> {
  const drafts: Draft[] = [];
  const dir = folder.drafts(slug);
  const names = (await entries(dir))
    .filter((e) => e.isFile() && e.name.endsWith(".json") && !isTempFile(e.name))
    .map((e) => e.name)
    .sort();
  for (const name of names) {
    const path = join(dir, name);
    const draft = await readJsonFile(folder, path, DraftSchema, report);
    if (!draft) continue;
    const id = name.slice(0, -".json".length);
    if (draft.id !== id || draft.project !== slug) {
      report({
        path: relative(folder.root, path),
        message: `a draft file is drafts/<id>.json in its project's folder (id ${draft.id}, project ${draft.project})`,
      });
      continue;
    }
    drafts.push(draft);
  }
  return drafts;
}

/**
 * The run records in `runtime/runs.jsonl` (§7.8), one JSON object per line.
 * A later line for the same run id replaces the earlier one, so the file can
 * be appended to as a run changes. Runs come back in the order of their first
 * line.
 */
export async function loadRuns(folder: DataFolder, report: Report): Promise<Run[]> {
  const text = await readText(folder.runs);
  if (text === undefined) return [];
  const runs = new Map<string, Run>();
  const path = relative(folder.root, folder.runs);
  for (const [i, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      report({ path, line: i + 1, message: "not valid JSON" });
      continue;
    }
    const run = RunSchema.safeParse(value);
    if (!run.success) {
      report({ path, line: i + 1, ...issue(run.error) });
      continue;
    }
    runs.set(run.data.id, run.data);
  }
  return [...runs.values()];
}

/**
 * `runtime/inbox.json` (§11): notices and dismissals. A missing file is an
 * empty inbox; an invalid one is reported and read as `undefined`, so the
 * engine never overwrites what it couldn't read.
 */
export async function loadInboxFile(
  folder: DataFolder,
  report: Report,
): Promise<InboxFile | undefined> {
  const text = await readText(folder.inbox);
  if (text === undefined) return { notices: [], dismissed: [] };
  return parseJson(folder, folder.inbox, text, InboxFileSchema, report);
}

/**
 * `runtime/entered.json` (§11): when the engine moved each ticket into its
 * state. A missing file is empty; an invalid one is reported and is
 * `undefined`, so the engine never writes over it (like `inbox.json`).
 */
export async function loadEnteredFile(
  folder: DataFolder,
  report: Report,
): Promise<EnteredFile | undefined> {
  const text = await readText(folder.entered);
  if (text === undefined) return {};
  return parseJson(folder, folder.entered, text, EnteredFileSchema, report);
}

async function readJsonFile<T>(
  folder: DataFolder,
  path: string,
  schema: Schema<T>,
  report: Report,
): Promise<T | undefined> {
  const text = await readText(path);
  if (text === undefined) return undefined;
  return parseJson(folder, path, text, schema, report);
}

function parseJson<T>(
  folder: DataFolder,
  path: string,
  text: string,
  schema: Schema<T>,
  report: Report,
): T | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    report({ path: relative(folder.root, path), message: "not valid JSON" });
    return undefined;
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    report({ path: relative(folder.root, path), ...issue(parsed.error) });
    return undefined;
  }
  return parsed.data;
}

function issue(error: { issues: readonly { path: readonly PropertyKey[]; message: string }[] }): {
  message: string;
  field?: string;
} {
  const first = error.issues[0];
  const field = first?.path.map(String).join(".");
  return { message: first?.message ?? "invalid", ...(field ? { field } : {}) };
}

async function entries(dir: string) {
  try {
    return await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}
