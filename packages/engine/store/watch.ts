/**
 * Watching the data folder for edits made by hand while the engine runs
 * (§5.6). Events are collected per path and handed over after a quiet moment,
 * since an editor saves a file in several steps.
 */
import { randomBytes } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { isTempFile, TEMP_SUFFIX } from "./atomic.ts";
import { isEditorFile } from "./layout.ts";

/** Milliseconds between writes of a probe file while {@link FolderWatcher.ready} waits. */
const PROBE_INTERVAL = 50;

export interface WatcherOptions {
  /** The folder to watch, recursively. It must exist. */
  dir: string;
  /** Milliseconds without events before the changed paths are handed over. */
  debounce: number;
  /** Receives the absolute paths that changed (or appeared, or went away). */
  onChange: (paths: string[]) => void | Promise<void>;
  onError?: ((error: unknown) => void) | undefined;
}

export class FolderWatcher {
  private readonly watcher: FSWatcher;
  private readonly changed = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running: Promise<void> = Promise.resolve();
  /** Probe files being waited for, by name, with what to call when one is seen. */
  private readonly probes = new Map<string, () => void>();
  private closed = false;

  constructor(private readonly options: WatcherOptions) {
    this.watcher = watch(options.dir, { recursive: true }, (_event, name) => {
      if (name) this.add(String(name));
    });
    this.watcher.on("error", (error) => options.onError?.(error));
  }

  /** Stops watching and hands over what was already seen. */
  async close(): Promise<void> {
    this.closed = true;
    this.watcher.close();
    await this.deliver();
  }

  /**
   * Resolves once the system reports events to this watcher, so an edit made
   * after that is seen; to `false` if none came within `timeout` ms.
   *
   * `fs.watch` can return before anything is watched. On macOS, Bun starts
   * the FSEvents stream on another thread, and stops and restarts every
   * stream of the process whenever a watcher is added or closed; the new
   * stream reports only what happens after it starts, so an edit in between
   * is never reported. Under load that gap lasts seconds. So a probe file
   * (a temporary file: git ignores it and start-up removes it) is written in
   * the folder until its event arrives, then removed. Wait for every watcher
   * started together: the last one's event comes from the last restart.
   */
  async ready(timeout = 5_000): Promise<boolean> {
    const name = `.watch-probe.${randomBytes(6).toString("hex")}${TEMP_SUFFIX}`;
    const path = join(this.options.dir, name);
    let seen = false;
    const arrived = new Promise<void>((resolve) => {
      this.probes.set(name, () => {
        seen = true;
        resolve();
      });
    });
    const until = Date.now() + timeout;
    try {
      for (let i = 0; !seen && !this.closed && Date.now() < until; i++) {
        await writeFile(path, `${i}\n`);
        await Promise.race([arrived, Bun.sleep(PROBE_INTERVAL)]);
      }
    } catch {
      // The folder went away, or can't be written: the watcher reports that itself.
    } finally {
      this.probes.delete(name);
      await rm(path, { force: true }).catch(() => {});
    }
    return seen;
  }

  private add(name: string): void {
    const parts = name.split(/[\\/]/);
    const file = parts[parts.length - 1] ?? "";
    if (parts.length === 1) this.probes.get(file)?.();
    if (parts.includes(".git") || isTempFile(file) || isEditorFile(file)) return;
    this.changed.add(join(this.options.dir, ...parts));
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.deliver().catch((error) => this.options.onError?.(error));
    }, this.options.debounce);
  }

  /** Hands over the changed paths, one batch at a time. */
  private deliver(): Promise<void> {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.running = this.running
      .catch(() => {})
      .then(async () => {
        if (this.changed.size === 0) return;
        const paths = [...this.changed].sort();
        this.changed.clear();
        await this.options.onChange(paths);
      });
    return this.running;
  }
}

/** A path relative to `root` with `/` separators, as git and the commit message show it. */
export function slashPath(relativePath: string): string {
  return sep === "/" ? relativePath : relativePath.split(sep).join("/");
}
