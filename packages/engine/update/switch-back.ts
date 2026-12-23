/**
 * The way back from a switch (spec §4.6, Health check and rollback). The
 * start script ends the new engine and moves `board-engine.previous` back
 * into place, then has that binary do what a shell script can't do safely:
 *
 * - `board-engine --switch-back "<id>" [ran]`: puts the data folder back if
 *   the new engine migrated it, marks the version failed and raises the item.
 *   The reason (the new engine's last output) comes on standard input, and
 *   `ran` says that the script started the new engine. A version that never
 *   ran isn't marked failed;
 * - `board-engine --keep-switched`: forgets an unfinished switch, for a
 *   binary that `board engine install` put in place meanwhile.
 *
 * No engine runs while either does its work.
 */
import { type DataRollback, restoreBeforeMigration } from "../store/rollback.ts";
import {
  endSwitch,
  readUpdateState,
  unfinishedSwitch,
  withSwitchFailure,
  writeUpdateState,
} from "./state.ts";

/** The most of the new engine's output that is kept as the reason. */
const MAX_REASON = 2_000;

export interface SwitchBackOptions {
  stateFile: string;
  /** This binary's version: the previous engine's. */
  version: string;
  /** The switch's id, as the script read it. */
  id: string;
  reason: string;
  /** The script started the new engine; without it, the switch's record and the data folder say so. */
  ran?: boolean;
  now?: Date;
  log?: (message: string) => void;
  /** The newest data format this engine understands; tests pass their own. */
  dataFormat?: number;
}

/**
 * Records the rollback; resolves with what to print. Throws when the switch
 * isn't this binary's to go back from, or the data folder can't be put back:
 * the switch then stays unfinished, and the script's next start tries again.
 */
export async function switchBack(options: SwitchBackOptions): Promise<string> {
  const log = options.log ?? ((message) => console.error(message));
  const state = await readUpdateState(options.stateFile, log);
  const record = state.switch;
  if (!record || record.id !== options.id) {
    throw new Error(`${options.stateFile} has no switch ${JSON.stringify(options.id)}`);
  }
  // Neither unfinished nor just done: the engine undid it itself (its script
  // went on after all), so there is nothing to go back from.
  if (state.switching !== record.id && state.switched !== record.id) {
    return `the switch to v${record.to} was already undone`;
  }
  if (record.from !== options.version) {
    throw new Error(
      `this is v${options.version}, not v${record.from}, which ran before the switch`,
    );
  }
  const at = (options.now ?? new Date()).toISOString();
  const data = await restoreBeforeMigration(record.data_dir, {
    head: record.head,
    version: record.to,
    ...(options.dataFormat !== undefined ? { format: options.dataFormat } : {}),
  });
  const why = cleanReason(options.reason) || "it didn't come up healthy";
  const reason = data ? `${why}${describeRestore(data, record.to)}` : why;
  const ran = options.ran || record.ran || state.switched === record.id || data !== undefined;
  endSwitch(state);
  delete state.switched;
  // Moved back into place, so it isn't kept as the previous one any more.
  delete state.previous;
  if (!ran) {
    // Nothing is known against the version. When the engine undid the switch
    // but for its binary, it said why; that stays the reason.
    const { last } = state;
    if (last?.result !== "refused" || last.to !== record.to || last.at < record.at) {
      const failure = { from: record.from, to: record.to, at, reason };
      state.last = { result: "refused", ...failure };
      state.items = withSwitchFailure(state.items, failure);
    }
    await writeUpdateState(options.stateFile, state);
    return `the switch to v${record.to} didn't happen; v${record.from} goes on`;
  }
  state.last = { result: "rolled_back", from: record.from, to: record.to, at, reason };
  state.failed = [
    ...state.failed.filter((f) => f.version !== record.to),
    { version: record.to, reason, at, rolled_back: true },
  ];
  state.items = [
    ...state.items.filter((item) => item.kind !== "update_done"),
    {
      id: `update_failed:v${record.to}:rolled_back@${at}`,
      kind: "update_failed",
      version: record.to,
      reason: `v${record.to} didn't come up healthy and was rolled back to v${record.from}: ${reason}`,
      since: at,
      running: record.from,
    },
  ];
  await writeUpdateState(options.stateFile, state);
  return `v${record.to} was rolled back to v${record.from}: ${reason}`;
}

/** What became of a migrated data folder, to go after a reason. */
function describeRestore(data: DataRollback, version: string): string {
  if (data.branch === undefined) return "";
  let text =
    "; the data folder is back as it was before the migration, and its migrated state is on " +
    `the branch ${data.branch}`;
  if (data.carried.length > 0) {
    text += `; edited by hand while v${version} ran, and carried back: ${data.carried.join(", ")}`;
  }
  if (data.setAside.length > 0) {
    text +=
      `; changed while v${version} ran, and not carried back (find it on that branch): ` +
      data.setAside.join(", ");
  }
  return text;
}

/** Forgets an unfinished switch: the binary there now was put there by hand. */
export async function keepSwitched(
  stateFile: string,
  log: (message: string) => void = (message) => console.error(message),
): Promise<void> {
  const state = await readUpdateState(stateFile, log);
  if (!unfinishedSwitch(state)) return;
  endSwitch(state);
  await writeUpdateState(stateFile, state);
}

/** Terminal output as one line of text: no control sequences, blank lines or endless tail. */
export function cleanReason(output: string): string {
  return (
    output
      // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal output has them.
      .replace(/\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-_])/g, "")
      .split(/[\r\n]+/)
      // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal output has them.
      .map((line) => line.replace(/[\x00-\x1f\x7f]/g, "").trim())
      .filter((line) => line !== "")
      .join(" | ")
      .slice(-MAX_REASON)
  );
}
