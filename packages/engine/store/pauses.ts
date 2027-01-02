/**
 * `runtime/paused.json` (§5.1, §7.1): the pause of everything and of single
 * projects, which survive a restart of the engine.
 *
 * While the file can't be used, everything counts as paused: an agent that
 * starts although the person paused it costs more than one that waits.
 */
import {
  type Pause,
  type PausesFile,
  PausesFileSchema,
  type ProjectPause,
} from "@herdr-board/core";
import { JsonFile } from "./json-file.ts";

export class Pauses {
  private constructor(
    private readonly file: JsonFile<PausesFile>,
    private readonly loadedAt: string,
    /** Called after a pause changed: of one project, or (`undefined`) of everything. */
    private readonly onChange: (project: string | undefined) => void,
  ) {}

  static async load(
    path: string,
    now: Date,
    onChange: (project: string | undefined) => void = () => {},
  ): Promise<Pauses> {
    const file = await JsonFile.load<PausesFile>(path, "runtime/paused.json", PausesFileSchema, {});
    return new Pauses(file, now.toISOString(), onChange);
  }

  problem(): string | undefined {
    const { invalid } = this.file;
    return (
      invalid &&
      `${invalid}: every project counts as paused until it is fixed or removed and the engine restarts`
    );
  }

  requireUsable(): void {
    this.file.requireUsable();
  }

  /** The pause of everything. */
  all(): Pause | undefined {
    return this.file.invalid !== undefined ? { at: this.loadedAt } : this.file.value.all;
  }

  /** A project's own pause, whatever holds for everything. */
  own(project: string): Pause | undefined {
    return this.file.value.projects?.[project];
  }

  /** Whether nothing may start in the project, and since when: its own pause, or everything's. */
  of(project: string): ProjectPause | undefined {
    const all = this.all();
    const own = this.own(project);
    if (all === undefined && own === undefined) return undefined;
    const since = [all?.at, own?.at]
      .filter((at) => at !== undefined)
      .reduce((a, b) => (Date.parse(a) <= Date.parse(b) ? a : b));
    return { since, all: all !== undefined };
  }

  /** Up to when a run of the project must have started for its agent to be ended; `undefined` when none is. */
  endBefore(project: string): number | undefined {
    const times = [this.all()?.end_before, this.own(project)?.end_before]
      .filter((at) => at !== undefined)
      .map((at) => Date.parse(at));
    return times.length === 0 ? undefined : Math.max(...times);
  }

  /**
   * Pauses a project, or everything without one. A pause that holds already
   * keeps its time; `end` also ends the agents of the runs started so far.
   */
  async pause(project: string | undefined, now: Date, end: boolean): Promise<void> {
    const at = now.toISOString();
    const paused = (before: Pause | undefined): Pause => ({
      ...(before ?? { at }),
      ...(end ? { end_before: at } : {}),
    });
    await this.change(project, (file) =>
      project === undefined
        ? { ...file, all: paused(file.all) }
        : { ...file, projects: { ...file.projects, [project]: paused(file.projects?.[project]) } },
    );
  }

  /** Lifts a project's own pause, or the one of everything; the other one stays. */
  async resume(project: string | undefined): Promise<void> {
    await this.change(project, ({ all, projects = {} }) => {
      if (project === undefined) return { projects };
      const { [project]: _, ...rest } = projects;
      return { ...(all ? { all } : {}), projects: rest };
    });
  }

  private async change(
    project: string | undefined,
    next: (file: PausesFile) => PausesFile,
  ): Promise<void> {
    if (await this.file.change(next)) this.onChange(project);
  }
}
