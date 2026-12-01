/**
 * Watching the data folder for edits made by hand while the engine runs
 * (§5.6). Events are collected per path and handed over after a quiet moment,
 * since an editor saves a file in several steps.
 */
import { type FSWatcher, watch } from "node:fs";
import { join, sep } from "node:path";
import { isTempFile } from "./atomic.ts";
import { isEditorFile } from "./layout.ts";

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

  constructor(private readonly options: WatcherOptions) {
    this.watcher = watch(options.dir, { recursive: true }, (_event, name) => {
      if (name) this.add(String(name));
    });
    this.watcher.on("error", (error) => options.onError?.(error));
  }

  /** Stops watching and hands over what was already seen. */
  async close(): Promise<void> {
    this.watcher.close();
    await this.deliver();
  }

  private add(name: string): void {
    const parts = name.split(/[\\/]/);
    const file = parts[parts.length - 1] ?? "";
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
