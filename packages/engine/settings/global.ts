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
 *   project's workflow needs or a permission set a project pre-approves
 *   (or makes one unusable for it, §7.12), is reported, and the settings in
 *   use stay.
 * - When `config.toml` is a symbolic link, the file it names is looked at
 *   every second too: an edit there raises no event in the config folder.
 */
import { lstat, readFile, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  editTomlReport,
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
  tomlLines,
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
  type WriteProblem,
} from "../store/store.ts";
import { FolderWatcher } from "../store/watch.ts";
import {
  applySettingsPatch,
  checkConfirmed,
  checkEditable,
  newProblems,
  rewrittenWarning,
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
  "web_url",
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
  /** The line each setting and table is written on in the file, by its dotted path (§12.5). */
  lines: Record<string, number>;
  restart_pending: RestartPending[];
}

/** What `PATCH /v1/settings` answers. */
export interface GlobalSettingsWrite extends GlobalSettingsView {
  changes: SettingChange[];
  /** The nodes now being checked (§12.5). */
  checking: string[];
  /** What the write did that the view should say: the file written afresh. */
  warnings: WriteProblem[];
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
  /**
   * Milliseconds between looks at the file a symbolic link `config.toml`
   * names (default 1000): editing it raises no event in the config folder.
   */
  linkPoll?: number;
  /** Leave the data folder (its copy of `config.toml`, the accounts' marks) alone until `writeCopy` (§4.6). */
  holdCopy?: boolean;
  /** Called when changed settings are in use (`store.global`); mustn't wait for anything. */
  onApplied?: () => void;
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
  /** Looks at a linked `config.toml`'s target while the engine runs. */
  private poller: ReturnType<typeof setInterval> | undefined;
  /** How the linked file was last seen (inode, size, times); `undefined` when it isn't a link. */
  private linkSeen: string | undefined;
  private closed = false;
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
    if (!options.holdCopy) await settings.writeCopy();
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
      // A link's target can be anywhere, and an edit of it raises no event
      // here, so it is looked at instead (stat calls only).
      settings.linkSeen = await linkState(settings.file);
      settings.poller = setInterval(() => {
        settings.pollLink().catch(settings.onError);
      }, options.linkPoll ?? 1000);
      settings.poller.unref?.();
    }
    return settings;
  }

  /**
   * Keeps the copy of `config.toml` as it was found at the start, and drops
   * the marks of accounts removed while the engine was stopped.
   */
  async writeCopy(): Promise<void> {
    await dropRemovedMarks(this.options.store, this.config);
    await this.options.store.writeConfigCopy(this.text, "manual");
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.poller) clearInterval(this.poller);
    this.poller = undefined;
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
    ).map((setting) => ({
      setting,
      running: running[setting] ?? null,
      file: file[setting] ?? null,
    }));
  }

  /** Reads a hand edit of `config.toml` (the watcher calls this). */
  async reload(): Promise<void> {
    await this.serial(() => this.sync());
  }

  /** Reads `config.toml` again when it is a link whose target changed. */
  private async pollLink(): Promise<void> {
    if (this.closed) return;
    const seen = await linkState(this.file);
    if (seen === this.linkSeen) return;
    this.linkSeen = seen;
    if (seen !== undefined && !this.closed) await this.reload();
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
      const permissions = newProblems(
        store.permissionProblemsWith(this.config),
        store.permissionProblemsWith(next),
      );
      if (permissions.length > 0) {
        throw new StoreValidationError(
          "invalid_settings",
          "a project's permission sets can't be used with this change",
          permissions,
        );
      }
      this.checkNodesInUse(next);
      checkConfirmed("global", this.config, next, request.confirm);
      const before = this.text ?? "";
      const { text, rewritten } = editTomlReport(before, next as Record<string, unknown>);
      const changes = settingChanges("global", current, next as Record<string, unknown>);
      const warnings = [
        ...newProblems(store.permissionWarnings(this.config), store.permissionWarnings(next)),
        ...(rewritten ? [rewrittenWarning(CONFIG_FILE)] : []),
      ];
      if (request.dryRun) {
        // The version stays the file's: nothing was written.
        return {
          ...this.view(next, this.text),
          changes,
          checking: [],
          warnings,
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
      return { ...this.view(next, this.text), changes, checking, warnings };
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
      lines: tomlLines(text ?? ""),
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
    const workflow = [
      ...newProblems(
        store.workflowProblemsWith(this.config),
        store.workflowProblemsWith(parsed.value),
      ),
      ...newProblems(
        store.permissionProblemsWith(this.config),
        store.permissionProblemsWith(parsed.value),
      ),
    ];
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
    this.options.onApplied?.();
    const checking = topology.replace(applied);
    if (nodes && checking.length > 0) nodes.recheck(checking).catch(this.onError);
    await dropRemovedMarks(store, applied);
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

/** A removed account's usage-limit mark goes with it; the others' are kept (§12.5). */
async function dropRemovedMarks(store: Store, config: GlobalConfig): Promise<void> {
  await store.accounts?.keepOnly(new Set(Object.keys(config.accounts ?? {})));
}

/**
 * How the file a symbolic link at `path` names looks now (inode, size and
 * times, or `missing`); `undefined` when `path` isn't a link.
 */
async function linkState(path: string): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isSymbolicLink()) return undefined;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  try {
    const info = await stat(path);
    return `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`;
  } catch (error) {
    if (isNotFound(error)) return "missing";
    throw error;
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
