/**
 * `runtime/removals.json` (§5.1, §7.1): the deleted projects whose terminals
 * and worktrees aren't all gone yet, so an engine that was stopped meanwhile,
 * or a worker that couldn't be reached, is cleaned up when it is back.
 */
import { type RemovalRecord, RemovalsFileSchema } from "@herdr-board/core";
import { JsonFile } from "./json-file.ts";

export class Removals {
  private constructor(private readonly file: JsonFile<RemovalRecord[]>) {}

  static async load(path: string): Promise<Removals> {
    return new Removals(await JsonFile.load(path, "runtime/removals.json", RemovalsFileSchema, []));
  }

  problem(): string | undefined {
    const { invalid } = this.file;
    return (
      invalid &&
      `${invalid}: what deleted projects left on their nodes stays there until it is fixed or removed and the engine restarts`
    );
  }

  requireUsable(): void {
    this.file.requireUsable();
  }

  all(): readonly RemovalRecord[] {
    return this.file.value;
  }

  /** Writes a removal, replacing its earlier version. */
  async put(record: RemovalRecord): Promise<void> {
    await this.file.change((all) => [...all.filter((r) => !isSame(r, record)), record]);
  }

  /** Takes out the runs that are cleaned up; a removal without any left goes. */
  async cleaned(record: RemovalRecord, runs: ReadonlySet<string>): Promise<void> {
    await this.file.change((all) =>
      all.flatMap((r) => {
        if (!isSame(r, record)) return [r];
        const left = r.runs.filter((run) => !runs.has(run.id));
        return left.length === 0 ? [] : [{ ...r, runs: left }];
      }),
    );
  }
}

/** A slug can be deleted again while an earlier removal of it still waits for a node. */
function isSame(a: RemovalRecord, b: RemovalRecord): boolean {
  return a.project === b.project && a.at === b.at;
}
