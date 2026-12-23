/**
 * The switch to a verified binary (spec §4.6, Switching), up to the moment
 * the start script takes over: waits for a quiet moment, holds back what
 * would change something, commits, records the switch, keeps the running
 * binary as `board-engine.previous`, puts the new one in its place, and
 * starts the start script with `--update` in a terminal of its own. That
 * script ends this engine and watches the new one (`probation.ts`), or goes
 * back (`switch-back.ts`).
 *
 * Whatever goes wrong before the script ends this engine is undone here, so
 * the engine runs on as it was. The undo goes in this order, and no step
 * that fails keeps the later ones from happening: the binary is put back,
 * `update.json` forgets the switch, changes are taken again, the engine's
 * work goes on, and only then the switch is reported as `refused`.
 */
import { access, copyFile, link, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { WriteGate } from "../api/gate.ts";
import type { NodeRuntime } from "../runtime/types.ts";
import { headCommit } from "../store/git.ts";
import type { Store } from "../store/store.ts";
import { sha256Hex } from "./release.ts";
import { START_SCRIPT_NAME, UPDATE_LABEL, UPDATE_TERMINAL_NAME } from "./rules.ts";
import {
  previousPath,
  type ReadyBinary,
  runVersion,
  type SwitchContext,
  type UpdateService,
  UpdateStoppedError,
} from "./service.ts";

/** How often the engine looks for a quiet moment. */
export const QUIET_POLL_MS = 250;
/**
 * How long this engine waits for the script to end it. One that still runs
 * then has a script that does nothing: the switch is undone.
 */
export const HANDOVER_MS = 60_000;

/** The engine's own work, as a switch sees it. */
export interface EngineWork {
  /** What is under way that a switch would cut short, or `undefined` in a quiet moment. */
  busy(): string | undefined;
  /** Stops starting anything new; resolves once what is under way is done. */
  hold(): Promise<void>;
  /** Goes on after a switch that didn't happen. */
  release(): Promise<void>;
}

export interface SwitcherOptions {
  /** The running engine's version. */
  version: string;
  /** The folder of the installed binary and the start script (`~/.local/bin`). */
  binDir: string;
  /** The folder the script's terminal starts in. */
  home: string;
  store: Store;
  runtime: NodeRuntime;
  gate: WriteGate;
  work: EngineWork;
  updater: () => Pick<UpdateService, "recordSwitch" | "switchUndone" | "switchFailed">;
  now?: () => Date;
  log?: (message: string) => void;
  /** Runs `<path> --version`; tests replace it. */
  runVersion?: (path: string) => Promise<string>;
  quietPollMs?: number;
  handoverMs?: number;
}

export class Switcher {
  private stopped = false;
  /** The switch being begun; for {@link stop}. */
  private beginning: Promise<void> | undefined;
  private handover: ReturnType<typeof setTimeout> | undefined;
  /** The binary now in this engine's place, once a switch replaced it. */
  private replaced: ReadyBinary | undefined;
  private readonly log: (message: string) => void;

  constructor(private readonly options: SwitcherOptions) {
    this.log = options.log ?? ((message) => console.warn(message));
  }

  /** Begins the switch (`UpdateServiceOptions.switchTo`); resolves once the start script runs. */
  switchTo(ready: ReadyBinary, context: SwitchContext): Promise<void> {
    const beginning = this.begin(ready, context);
    this.beginning = beginning;
    return beginning;
  }

  /**
   * The engine stops: a switch still waiting for its moment is given up,
   * and one being begun is first begun or undone.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.handover);
    await this.beginning?.catch(() => {});
    clearTimeout(this.handover);
  }

  private async begin(ready: ReadyBinary, context: SwitchContext): Promise<void> {
    const { gate, work } = this.options;
    for (;;) {
      await this.quiet(context);
      // From here on nothing that changes something gets in, and nothing new
      // starts; what slipped in since the look above ends first.
      gate.close();
      context.phase("switching");
      try {
        await work.hold();
        const busy = work.busy();
        if (busy === undefined) {
          context.recheck();
          await this.swap(ready);
          return;
        }
      } catch (error) {
        await this.goOn();
        throw error;
      }
      await this.goOn();
      await Bun.sleep(this.options.quietPollMs ?? QUIET_POLL_MS);
    }
  }

  /** Resolves in a moment when nothing is under way. */
  private async quiet(context: SwitchContext): Promise<void> {
    const { gate, work } = this.options;
    for (;;) {
      if (this.stopped) throw new UpdateStoppedError();
      if (gate.inFlight === 0 && work.busy() === undefined) return;
      context.phase("waiting");
      await Bun.sleep(this.options.quietPollMs ?? QUIET_POLL_MS);
    }
  }

  /**
   * The engine runs on: changing requests are let in, and its work starts
   * again. Never rejects, and the gate comes first: an engine whose work
   * doesn't start still mustn't refuse every change.
   */
  private async goOn(): Promise<void> {
    this.options.gate.open();
    if (this.stopped) return;
    await this.options.work.release().catch((error: unknown) => {
      this.log(`board-engine: going on after a switch that didn't happen: ${String(error)}`);
    });
  }

  private async swap(ready: ReadyBinary): Promise<void> {
    const { version, binDir, home, store, runtime } = this.options;
    const now = this.options.now ?? (() => new Date());
    const script = join(binDir, START_SCRIPT_NAME);
    await access(script).catch(() => {
      throw new Error(`there is no start script at ${script}; run board engine install again`);
    });
    // An earlier undo that couldn't put this engine's binary back.
    if (this.replaced) {
      const left = await this.undo();
      if (left !== undefined) throw new Error(left);
    }
    await this.checkBinaries(ready);
    // Pending changes are committed now, as on a stop (§4.5): this commit is
    // where the way back begins to look for a migration.
    await store.commit();
    // Being stopped by someone else, who starts the engine that is there now.
    if (this.stopped) throw new UpdateStoppedError();
    const head = await headCommit(store.dataDir).catch((error: unknown) => {
      throw new Error(`can't tell the data folder's last commit: ${String(error)}`);
    });
    await this.options.updater().recordSwitch({
      from: version,
      to: ready.version,
      at: now().toISOString(),
      data_dir: store.dataDir,
      head,
    });
    try {
      await this.replaceBinary(ready);
      await this.endScriptTerminals();
      await runtime.start("self", ["sh", script, "--update"], {
        name: UPDATE_TERMINAL_NAME,
        labels: { [UPDATE_LABEL]: "1" },
        cwd: home,
      });
    } catch (error) {
      // Should it have started after all, it must not end this engine now.
      if (this.replaced) await this.endScriptTerminals().catch(() => {});
      const left = await this.undo();
      if (left === undefined) throw error;
      throw new Error(`${error instanceof Error ? error.message : String(error)}; ${left}`);
    }
    this.log(`board-engine: switching from v${version} to v${ready.version}`);
    this.handover = setTimeout(() => {
      this.beginning = this.notHandedOver(ready).catch((error) => {
        this.log(`board-engine: undoing the switch to v${ready.version}: ${String(error)}`);
      });
    }, this.options.handoverMs ?? HANDOVER_MS);
    this.handover.unref?.();
  }

  /** Both binaries are what they should be: the new one as verified, the old one this engine's. */
  private async checkBinaries(ready: ReadyBinary): Promise<void> {
    const { version, binDir } = this.options;
    if (sha256Hex(new Uint8Array(await readFile(ready.path))) !== ready.sha256) {
      throw new Error(`${ready.path} changed since it was verified`);
    }
    const installed = join(binDir, "board-engine");
    const printed = await (this.options.runVersion ?? runVersion)(installed);
    const found = printed.trim().split(/\s/)[0];
    if (found !== version) {
      throw new Error(
        `${installed} is v${found}, not the running v${version}: it was replaced meanwhile`,
      );
    }
  }

  /** Keeps the running binary, then renames the new one over it: there is one at every moment. */
  private async replaceBinary(ready: ReadyBinary): Promise<void> {
    const { binDir } = this.options;
    const installed = join(binDir, "board-engine");
    const previous = previousPath(binDir);
    const temporary = `${previous}.new`;
    await linkOrCopy(installed, temporary);
    await rename(temporary, previous);
    await rename(ready.path, installed);
    this.replaced = ready;
  }

  /**
   * Undoes a switch: this engine's binary is put back and the switch
   * forgotten. When the binary can't be, the switch stays unfinished, so the
   * next start goes back from it; resolves with that, for the reason.
   */
  private async undo(): Promise<string | undefined> {
    const { version, binDir } = this.options;
    if (this.replaced) {
      try {
        await this.putBack(this.replaced);
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        return (
          `v${version} runs on, but its binary couldn't be put back in ${binDir} (${why}): ` +
          "the engine's next start goes back to it"
        );
      }
    }
    await this.options.updater().switchUndone();
    return undefined;
  }

  /** Undoes {@link replaceBinary}: the new binary waits again where it did, if it can. */
  private async putBack(ready: ReadyBinary): Promise<void> {
    const { binDir } = this.options;
    const installed = join(binDir, "board-engine");
    await linkOrCopy(installed, ready.path).catch(async (error: unknown) => {
      // Only a download is lost: the next check makes it again.
      this.log(`board-engine: can't keep v${ready.version} for later: ${String(error)}`);
      await rm(ready.path, { force: true }).catch(() => {});
    });
    await rename(previousPath(binDir), installed);
    this.replaced = undefined;
  }

  /** Ends and removes the start script's terminals, so its name is free. */
  private async endScriptTerminals(): Promise<void> {
    const { runtime } = this.options;
    for (const terminal of await runtime.list("self", { [UPDATE_LABEL]: "1" })) {
      if (terminal.state === "live") await runtime.kill(terminal.address);
      await runtime.remove(terminal.address).catch(() => {});
    }
  }

  /** The script didn't end this engine in time: it is ended, and the switch undone. */
  private async notHandedOver(ready: ReadyBinary): Promise<void> {
    await this.endScriptTerminals().catch((error: unknown) => {
      // It may still end this engine; the binary it then starts is this one's.
      this.log(`board-engine: can't end the start script's terminal: ${String(error)}`);
    });
    if (this.stopped) return; // It did end this engine, just now.
    const left = await this.undo();
    await this.goOn();
    const reason =
      `the start script (${START_SCRIPT_NAME} --update) didn't end the running engine within ` +
      `${Math.round((this.options.handoverMs ?? HANDOVER_MS) / 1000)} s`;
    await this.options
      .updater()
      .switchFailed(ready.version, left === undefined ? reason : `${reason}; ${left}`);
  }
}

/** A second name for a file, or a copy where the file system has no links. */
async function linkOrCopy(source: string, target: string): Promise<void> {
  await rm(target, { force: true });
  try {
    await link(source, target);
  } catch {
    await copyFile(source, target);
  }
}
