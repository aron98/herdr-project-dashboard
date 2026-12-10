/**
 * The global settings, `config.toml` (§12.1), read and written through the
 * API and watched for hand edits (§12.5).
 *
 * - A write changes only the settings it names (§12.5, {@link editToml}),
 *   after the same validation as at start-up, and is refused when the file
 *   changed since the version it was based on.
 * - A change is applied at once where it can be: limits, profiles, nodes
 *   (re-checked when added or when their roles or runtime changed) and the
 *   commit interval. The settings that need a restart keep the value the
 *   engine started with and are listed under `restart_pending`.
 * - Every change, through the API (`human`) or by hand (`manual`), is
 *   committed as a copy at `config/config.toml` in the data folder.
 * - A hand edit that makes the file invalid, or that takes away a profile a
 *   project's workflow needs, is reported, and the settings in use stay.
 */
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  editToml,
  effectiveGlobal,
  type GlobalConfig,
  GlobalConfigSchema,
  isRunInProgress,
  parseGlobalConfig,
  type RestartPending,
  SELF_NODE,
  type SettingChange,
  type SettingSource,
  settingChanges,
} from "@herdr-board/core";
import type { NodesService } from "../nodes/service.ts";
import type { Topology } from "../nodes/topology.ts";
import { fileMode, linkTarget, removeTempFilesOf, writeFileAtomic } from "../store/atomic.ts";
import type { Author } from "../store/commits.ts";
import { isNotFound } from "../store/keys.ts";
import type { StoreProblem } from "../store/load.ts";
import {
  InvalidFileError,
  type Store,
  StoreConflictError,
  StoreValidationError,
} from "../store/store.ts";
import { FolderWatcher } from "../store/watch.ts";
import {
  applySettingsPatch,
  checkConfirmed,
  checkEditable,
  newProblems,
  type SettingsWriteRequest,
  settingsVersion,
  unifiedDiff,
  validSettings,
} from "./patch.ts";

/** The settings that wait for the engine's next start (§12.5). */
export const RESTART_SETTINGS = [
  "allow_public_bind",
  "bind",
  "tls_cert",
  "tls_key",
  "data_dir",
  "worktree_root",
] as const;

export const CONFIG_FILE = "config.toml";

/** What `GET /v1/settings` answers (§13.3). */
export interface GlobalSettingsView {
  file: string;
  version: string | null;
  settings: GlobalConfig;
  effective: Record<string, unknown>;
  sources: Record<string, SettingSource>;
  restart_pending: RestartPending[];
}

/** What `PATCH /v1/settings` answers. */
export interface GlobalSettingsWrite extends GlobalSettingsView {
  changes: SettingChange[];
  /** The nodes now being checked (§12.5). */
  checking: string[];
  /** `dry_run` only: the change to the file's text, unified. */
  diff?: string;
}

export interface GlobalSettingsOptions {
  /** Where `config.toml` is. */
  configDir: string;
  store: Store;
  topology: Topology;
  nodes?: NodesService | undefined;
  /** The settings the engine started with; those that need a restart keep these values. */
  running: GlobalConfig;
  /** Watch `config.toml` for hand edits; on by default. */
  watch?: boolean;
  /** Milliseconds without events before a hand edit is read. */
  watchDebounce?: number;
  onError?: (error: unknown) => void;
}

export class GlobalSettings {
  readonly file: string;
  /** The file's text as last read or written; `null` when there is none. */
  private text: string | null = null;
  /** The file's settings as last read valid. */
  private config: GlobalConfig = {};
  /** Why the file on disk is invalid, while it is. */
  private invalid: StoreProblem[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private watcher: FolderWatcher | undefined;
  private readonly onError: (error: unknown) => void;

  private constructor(private readonly options: GlobalSettingsOptions) {
    this.file = join(options.configDir, CONFIG_FILE);
    this.onError = options.onError ?? ((error) => console.error("config.toml:", error));
  }

  /**
   * Reads `config.toml` as the engine started with it (already validated),
   * brings the copy in the data folder up to date (`manual`: changed while
   * the engine was stopped) and starts watching the file.
   */
  static async open(options: GlobalSettingsOptions): Promise<GlobalSettings> {
    const settings = new GlobalSettings(options);
    // A write cut short leaves its temporary file next to the file it replaces.
    await removeTempFilesOf(settings.file);
    await removeTempFilesOf(await linkTarget(settings.file));
    settings.text = await readOptional(settings.file);
    settings.config = options.running;
    await options.store.writeConfigCopy(settings.text, "manual");
    if (options.watch ?? true) {
      settings.watcher = new FolderWatcher({
        dir: options.configDir,
        debounce: options.watchDebounce ?? 100,
        onChange: (paths) => {
          if (!paths.some((p) => basename(p) === CONFIG_FILE)) return;
          return settings.reload().catch(settings.onError);
        },
        onError: settings.onError,
      });
      await settings.watcher.ready();
    }
    return settings;
  }

  async close(): Promise<void> {
    await this.watcher?.close();
    this.watcher = undefined;
    await this.queue.catch(() => {});
  }

  /** `GET /v1/settings`: the file as it is now, a hand edit not yet seen included. */
  async read(): Promise<GlobalSettingsView> {
    return this.serial(async () => {
      await this.sync();
      return this.view(this.config, this.text);
    });
  }

  /** Problems with `config.toml` for `/v1/health` (`invalid_files`, with its full path). */
  problems(): StoreProblem[] {
    return [...this.invalid];
  }

  /** The settings written but not yet in use (§12.5), as the file is now. */
  restartPending(config: GlobalConfig = this.config): RestartPending[] {
    const running = effectiveGlobal(this.options.running).effective;
    const file = effectiveGlobal(config).effective;
    return RESTART_SETTINGS.filter(
      (s) => JSON.stringify(running[s]) !== JSON.stringify(file[s]),
    ).map((setting) => ({ setting, running: running[setting], file: file[setting] }));
  }

  /** Reads a hand edit of `config.toml` (the watcher calls this). */
  async reload(): Promise<void> {
    await this.serial(() => this.sync());
  }

  /** `PATCH /v1/settings` (§13.3). */
  async write(request: SettingsWriteRequest): Promise<GlobalSettingsWrite> {
    return this.serial(async () => {
      await this.sync();
      if (this.invalid.length > 0) throw new InvalidFileError(this.file);
      const version = settingsVersion(this.text);
      if (request.version !== version) {
        throw new StoreConflictError(
          "settings_conflict",
          "config.toml changed since it was read; read it again and send the edits on the new version",
          { version, settings: this.config },
        );
      }
      const current = this.config as Record<string, unknown>;
      const patched = applySettingsPatch("global", current, request.patch);
      checkEditable("global", current, patched);
      const next = validSettings(GlobalConfigSchema, patched);
      // Only what this change breaks is its fault; a problem already there stays reported.
      const { store } = this.options;
      const workflow = newProblems(
        store.workflowProblemsWith(this.config),
        store.workflowProblemsWith(next),
      );
      if (workflow.length > 0) {
        throw new StoreValidationError(
          "invalid_workflow",
          "a project's workflow needs a profile this removes",
          workflow,
        );
      }
      this.checkNodesInUse(next);
      checkConfirmed("global", this.config, next, request.confirm);
      const before = this.text ?? "";
      const text = editToml(before, next as Record<string, unknown>);
      const changes = settingChanges("global", current, next as Record<string, unknown>);
      if (request.dryRun) {
        return {
          ...this.view(next, text),
          changes,
          checking: [],
          diff: unifiedDiff(before, text, CONFIG_FILE),
        };
      }
      if (text !== before || this.text === null) {
        // Through a symbolic link to the file it names, keeping the file's mode.
        const target = await linkTarget(this.file);
        await writeFileAtomic(target, text, await fileMode(target));
        this.text = text;
      }
      this.config = next;
      const checking = await this.apply(next, "human");
      return { ...this.view(next, this.text), changes, checking };
    });
  }

  private view(config: GlobalConfig, text: string | null): GlobalSettingsView {
    const { effective, sources } = effectiveGlobal(config);
    return {
      file: this.file,
      version: settingsVersion(text),
      settings: config,
      effective,
      sources,
      restart_pending: this.restartPending(config),
    };
  }

  /**
   * Inside the queue: reads the file and, when it changed by hand, applies
   * it (valid) or reports it (invalid, the settings in use staying).
   */
  private async sync(): Promise<void> {
    const text = await readOptional(this.file);
    if (text === this.text) return;
    this.text = text;
    const parsed = parseGlobalConfig(text ?? "");
    if (!parsed.ok) {
      this.invalid = parsed.issues.map((issue) => ({
        path: this.file,
        message: issue.message,
        ...(issue.path !== "" ? { field: issue.path } : {}),
        ...(issue.line !== undefined ? { line: issue.line } : {}),
      }));
      this.options.store.changes.record({ kind: "settings" });
      return;
    }
    // The same check as a write through the API: a hand edit that takes away a
    // profile a project's workflow needs is invalid too (§12.5).
    // A field here would be the workflow's, not this file's: the message names
    // the project and the profile.
    const { store } = this.options;
    const workflow = newProblems(
      store.workflowProblemsWith(this.config),
      store.workflowProblemsWith(parsed.value),
    );
    if (workflow.length > 0) {
      this.invalid = workflow.map((p) => ({ path: this.file, message: p.message }));
      store.changes.record({ kind: "settings" });
      return;
    }
    this.invalid = [];
    this.config = parsed.value;
    await this.apply(parsed.value, "manual");
  }

  /**
   * Puts valid settings to use (§12.5) and commits the copy as `author`.
   * Returns the nodes now being checked.
   */
  private async apply(config: GlobalConfig, author: Author): Promise<string[]> {
    const { store, topology, nodes } = this.options;
    const applied = this.withRunning(config);
    store.setGlobal(applied);
    const checking = topology.replace(applied);
    if (nodes && checking.length > 0) nodes.recheck(checking).catch(this.onError);
    await store.writeConfigCopy(this.text, author);
    store.changes.record({ kind: "settings" });
    return checking;
  }

  /** `config` with the settings that need a restart as the engine started with them. */
  private withRunning(config: GlobalConfig): GlobalConfig {
    const applied: Record<string, unknown> = { ...config };
    const running = this.options.running as Record<string, unknown>;
    for (const setting of RESTART_SETTINGS) {
      if (running[setting] === undefined) delete applied[setting];
      else applied[setting] = running[setting];
    }
    return applied as GlobalConfig;
  }

  /**
   * Refuses to remove a node with unfinished runs, or one a project's
   * `[nodes.<name>] clone` or `default_node` names (§12.5): 409 `node_in_use`.
   */
  private checkNodesInUse(next: GlobalConfig): void {
    const before = Object.keys(this.config.nodes ?? { [SELF_NODE]: {} });
    const after = new Set(Object.keys(next.nodes ?? { [SELF_NODE]: {} }));
    const { store } = this.options;
    for (const node of before.filter((n) => !after.has(n))) {
      const runs = store
        .runs()
        .filter((r) => r.node === node && isRunInProgress(r))
        .map((r) => r.id);
      const projects = store
        .projects()
        .filter((p) => (p.nodes && Object.hasOwn(p.nodes, node)) || p.default_node === node)
        .map((p) => p.slug);
      if (runs.length === 0 && projects.length === 0) continue;
      const why = [
        runs.length > 0 ? `unfinished runs (${runs.join(", ")})` : "",
        projects.length > 0 ? `projects that name it (${projects.join(", ")})` : "",
      ]
        .filter(Boolean)
        .join(" and ");
      throw new StoreConflictError(
        "node_in_use",
        `node ${node} can't be removed while it has ${why}; remove it from those projects' settings first`,
        { node, runs, projects },
      );
    }
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn);
    this.queue = run.catch(() => {});
    return run;
  }
}

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}
