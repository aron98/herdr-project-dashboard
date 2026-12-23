/**
 * `~/.local/state/herdr-board/update.json` (spec §4.6): what the update
 * remembers across restarts, and what the engine and the start script tell
 * each other during a switch. The engine reads and writes it as JSON; the
 * start script, which has no JSON reader, only looks for two of its lines:
 *
 * - `  "switching": "<id>"` while a switch isn't finished (the script ran a
 *   new engine that isn't healthy yet, or never got that far);
 * - `  "switched": "<id>"` once the new engine recorded that it is healthy.
 *
 * Both are top-level strings, so the pretty-printed file has each on a line
 * of its own, indented by two spaces. That is part of the update rules
 * (`UPDATE_RULES`) a start script and an engine agree on: changing it
 * raises them.
 */
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { UpdateHealth, UpdateInboxKind } from "@herdr-board/core";
import { writeFileAtomic } from "../store/atomic.ts";

/** `~/.local/state/herdr-board/update.json`. */
export function defaultUpdateStateFile(home: string): string {
  return join(home, ".local", "state", "herdr-board", "update.json");
}

export interface StoredItem {
  id: string;
  kind: UpdateInboxKind;
  version: string | null;
  reason: string;
  since: string;
  /** The version that ran when it was raised: a later one means an update succeeded. */
  running?: string;
  dismissed_at?: string;
}

export interface FailedMark {
  version: string;
  reason: string;
  at: string;
  /**
   * The version ran and was switched back, so it isn't tried again by
   * itself. Without it the binary was refused before any switch, and the
   * mark goes once that binary verifies.
   */
  rolled_back?: true;
}

/** The latest switch's result (`update.last` in `/v1/health`). */
export type SwitchResult = NonNullable<UpdateHealth["last"]>;

/** A switch the engine began: what the way back needs. */
export interface SwitchRecord {
  /** `<from> <to> <when>`: the script reads the versions from it. */
  id: string;
  from: string;
  to: string;
  at: string;
  /** The data folder, for a rollback across a migration. */
  data_dir: string;
  /** Its last commit before the switch; `null` when it had none. */
  head: string | null;
  /** The new engine started; it records that itself, before it is healthy. */
  ran?: boolean;
}

export interface UpdateState {
  failed: FailedMark[];
  items: StoredItem[];
  /** The version kept as `board-engine.previous`. */
  previous?: string;
  last?: SwitchResult;
  /** The latest switch; kept after it ended, for a new engine that ends right after. */
  switch?: SwitchRecord;
  /** The unfinished switch's id. */
  switching?: string;
  /** The id of the switch whose new engine is healthy. */
  switched?: string;
  /** Keys a later engine wrote are kept. */
  [other: string]: unknown;
}

/** A switch's id: both versions and when, so the script needn't read more. */
export function switchId(from: string, to: string, at: string): string {
  return `${from} ${to} ${at}`;
}

/** The switch that isn't finished, if there is one. */
export function unfinishedSwitch(state: UpdateState): SwitchRecord | undefined {
  return state.switch !== undefined && state.switching === state.switch.id
    ? state.switch
    : undefined;
}

/**
 * The items with one for a switch that didn't happen. There is one per
 * version: it stays as it is, dismissed or not, while the reason is the same;
 * another reason is a new item in its place.
 */
export function withSwitchFailure(
  items: readonly StoredItem[],
  failure: { from: string; to: string; at: string; reason: string },
): StoredItem[] {
  const { from, to, at } = failure;
  const id = `update_failed:v${to}:switch@`;
  const reason = `the switch to v${to} didn't happen: ${failure.reason}`;
  if (items.some((item) => item.id.startsWith(id) && item.reason === reason)) return [...items];
  return [
    ...items.filter((item) => !item.id.startsWith(id)),
    { id: `${id}${at}`, kind: "update_failed", version: to, reason, since: at, running: from },
  ];
}

/** Drops the unfinished mark; the record itself stays. */
export function endSwitch(state: UpdateState): void {
  delete state.switching;
}

/**
 * Reads the state; an empty one when there is no file. A file that can't be
 * read or isn't JSON is one too, reported through `log`.
 */
export async function readUpdateState(
  path: string,
  log: (message: string) => void,
): Promise<UpdateState> {
  const empty: UpdateState = { failed: [], items: [] };
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      log(`board-engine: can't read ${path}: ${String(error)}`);
    }
    return empty;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not a JSON object");
    }
  } catch (error) {
    log(`board-engine: ${path} is not valid JSON, starting afresh: ${error}`);
    return empty;
  }
  const { previous, last, switch: record, switching, switched, ...rest } = parsed as UpdateState;
  return {
    ...rest,
    failed: Array.isArray(rest.failed) ? rest.failed.filter(isFailedMark) : [],
    items: Array.isArray(rest.items) ? rest.items.filter(isStoredItem) : [],
    ...(typeof previous === "string" ? { previous } : {}),
    ...(isSwitchResult(last) ? { last } : {}),
    ...(isSwitchRecord(record) ? { switch: record } : {}),
    ...(typeof switching === "string" ? { switching } : {}),
    ...(typeof switched === "string" ? { switched } : {}),
  };
}

/** Writes the state atomically and flushed to disk: a switch must survive a power cut. */
export async function writeUpdateState(path: string, state: UpdateState): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFileAtomic(path, `${JSON.stringify(state, null, 2)}\n`, 0o600);
}

function strings(value: unknown, ...names: string[]): boolean {
  if (typeof value !== "object" || value === null) return false;
  return names.every((name) => typeof (value as Record<string, unknown>)[name] === "string");
}

function isFailedMark(value: unknown): value is FailedMark {
  return strings(value, "version", "reason", "at");
}

function isSwitchResult(value: unknown): value is SwitchResult {
  const v = value as SwitchResult;
  return (
    strings(value, "from", "to", "at") &&
    (v.result === "updated" || v.result === "rolled_back" || v.result === "refused") &&
    (v.reason === null || typeof v.reason === "string")
  );
}

function isSwitchRecord(value: unknown): value is SwitchRecord {
  const v = value as SwitchRecord;
  return (
    strings(value, "id", "from", "to", "at", "data_dir") &&
    (v.head === null || typeof v.head === "string")
  );
}

function isStoredItem(value: unknown): value is StoredItem {
  const v = value as StoredItem;
  return (
    strings(value, "id", "reason", "since") &&
    (v.kind === "update_available" || v.kind === "update_failed" || v.kind === "update_done") &&
    (v.version === null || typeof v.version === "string")
  );
}
