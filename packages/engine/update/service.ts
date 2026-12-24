/**
 * The update check (spec §4.6): the engine checks its channel one minute
 * after it starts to listen and then every `[update] interval`, verifies the
 * latest release's signed `SHA256SUMS`, and, when the release is newer and
 * the engine installs by itself, downloads its platform's binary to a
 * temporary file next to the running one, checks its SHA-256 and the
 * version it prints, and begins the switch to it (`switch.ts`) unless a
 * client of agent runs isn't ready for it (`contracts.ts`). Everything that
 * goes wrong raises an inbox item and never touches the running
 * binary.
 *
 * What it remembers across restarts (the versions marked failed, its inbox
 * items and their dismissals) is in `~/.local/state/herdr-board/update.json`,
 * not the data folder: it is the node's, as the binary is (`state.ts`).
 */
import { realpathSync } from "node:fs";
import { chmod, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  CONFIG_DEFAULTS,
  compareVersions,
  durationMs,
  type InboxUpdate,
  isPrerelease,
  parseEngineVersionLine,
  type UpdateChannel,
  type UpdateConfig,
  type UpdateHealth,
  type UpdateInboxKind,
} from "@herdr-board/core";
import { describeWaiting, type WaitingClients } from "./contracts.ts";
import {
  abortable,
  DEFAULT_RELEASE_SOURCE,
  fetchSmall,
  fetchToFile,
  latestUrl,
  type ReleaseFetch,
  releaseUrl,
  TransientUpdateError,
} from "./fetch.ts";
import type { MinisignPublicKey } from "./minisign.ts";
import {
  checkAsset,
  MAX_ASSET_BYTES,
  MAX_SUMS_BYTES,
  ReleaseError,
  SUMS_NAME,
  sha256Hex,
  type VerifiedRelease,
  verifyRelease,
} from "./release.ts";
import { UPDATE_RULES, UPDATE_RULES_ENV } from "./rules.ts";
import {
  readUpdateState,
  type UpdateState as StateFile,
  type StoredItem,
  type SwitchRecord,
  switchId,
  unfinishedSwitch,
  withSwitchFailure,
  writeUpdateState,
} from "./state.ts";

export { UPDATE_RULES, UPDATE_RULES_ENV } from "./rules.ts";
export { defaultUpdateStateFile } from "./state.ts";

/** The engine first checks this long after it starts to listen (spec §4.6). */
export const FIRST_CHECK_MS = 60_000;
/** This many failed checks in a row raise `update_failed` (spec §4.6). */
export const FAILED_CHECKS_FOR_ITEM = 3;
/** A release signed longer ago than this is a sign of a frozen source (spec §4.6). */
export const STALE_RELEASE_MS = 90 * 86_400_000;
/** How long the new binary has to print its version (spec §4.6, Trust step 4). */
export const VERSION_TRY_MS = 10_000;
/** `update_done` and the pulse's note about it stay this long (spec §4.6). */
export const UPDATE_DONE_MS = 86_400_000;
/** A check, its download included, is given up after this long (spec §4.6). */
export const CHECK_DEADLINE_MS = 30 * 60_000;
/** `update.json` that couldn't be written is tried again after this long. */
const SAVE_RETRY_MS = 60_000;
/** The longest delay one timer takes; a longer one overflows and fires at once. */
export const MAX_TIMER_MS = 2 ** 31 - 1;

/** `<os>-<arch>` as release assets name it (`linux-x64`, `darwin-arm64`). */
export function enginePlatform(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  return `${platform}-${arch}`;
}

/** The engine's release asset for a platform. */
export function engineAsset(platform: string): string {
  return `board-engine-${platform}`;
}

/** The temporary file a verified binary waits in (spec §4.6, Switching step 1). */
export function downloadPath(binDir: string, version: string): string {
  return join(binDir, `.board-engine-${version}.download`);
}

/** The version a {@link downloadPath} file name is for, if it is one. */
function downloadVersion(name: string): string | undefined {
  return /^\.board-engine-(.+)\.download$/.exec(name)?.[1];
}

/** Where the binary a switch replaces is kept (spec §4.6, Switching step 3). */
export function previousPath(binDir: string): string {
  return join(binDir, "board-engine.previous");
}

/** What the update is doing (`GET /v1/health`'s `update.state`, §13.3). */
export type UpdateState = UpdateHealth["state"];

/** Why the engine doesn't install the latest release (§13.3). */
export type UpdateReason =
  | "channel_off"
  | "marked_failed"
  | "cannot_switch"
  | "contract_blocked"
  | "up_to_date"
  | "pre_release"
  | "stale_release"
  | "check_failed"
  | ReleaseError["check"];

/** The result of a check: `GET /v1/engine/update` (§13.3). */
export interface UpdateCheckResult {
  /** The running version. */
  current: string;
  /** The newest release, when the check verified one. */
  latest: string | null;
  verified: boolean;
  /** Whether the engine would install it by itself. */
  would_install: boolean;
  reason: UpdateReason | null;
  /** The reason in words, for a person. */
  message: string | null;
  checked_at: string | null;
  /** With `contract_blocked`: the workers' clients to update first. */
  workers?: WaitingClients["workers"];
  /** With `contract_blocked`: the `omac` runs it waits for. */
  runs?: WaitingClients["runs"];
}

/** Whether this engine may switch its binary by itself (spec §4.6, Which engines update themselves). */
export type SwitchAbility = { ok: true } | { ok: false; reason: string };

/** A request to install (`POST /v1/engine/update`) the engine refuses: a 409 with this code (§13.3). */
export class UpdateRefusedError extends Error {
  override name = "UpdateRefusedError";
  constructor(
    readonly code:
      | "up_to_date"
      | "cannot_switch"
      | "contract_blocked"
      | "update_refused"
      | "updating",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/**
 * An install on request whose check failed for a reason that says nothing
 * about the release (the network, a full disk): a 503 `check_failed` (§13.3).
 */
export class UpdateCheckFailedError extends Error {
  override name = "UpdateCheckFailedError";
}

/** A check given up, or not begun, because the engine is stopping: a 503 `unavailable`. */
export class UpdateStoppedError extends Error {
  override name = "UpdateStoppedError";
  constructor() {
    super("the engine is stopping");
  }
}

/** Clients that a switch must wait for turned up as it was about to begin (spec §4.6). */
export class ClientsWaitError extends Error {
  override name = "ClientsWaitError";
}

/** A binary verified and waiting for the switch. */
export interface ReadyBinary {
  version: string;
  path: string;
  /** Its SHA-256, checked once more as the switch begins. */
  sha256: string;
  /** The contracts it serves. */
  contract: number;
  min_contract: number;
}

/** What a switch asks and tells the service while it begins. */
export interface SwitchContext {
  /** `waiting` for a quiet moment (`update.state` `ready`), or `switching`. */
  phase(phase: "waiting" | "switching"): void;
  /** Throws a {@link ClientsWaitError} when a client now holds the switch back. */
  recheck(): void;
}

export interface UpdateServiceOptions {
  /** The running engine's version. */
  version: string;
  /** `[update]` as config.toml has it now; without it, channel `off`. */
  config: () => UpdateConfig | undefined;
  /** Whether this engine may switch by itself. */
  canSwitch: SwitchAbility;
  /** `<os>-<arch>`; this machine's by default. */
  platform?: string;
  /** The folder of the installed binary (`~/.local/bin`), where downloads wait. */
  binDir: string;
  /** `update.json`. */
  stateFile: string;
  /** The pinned release keys. */
  keys: readonly MinisignPublicKey[];
  /** Fetches release files; plain `fetch` by default. Tests pass a fake release server. */
  fetch?: ReleaseFetch;
  now?: () => Date;
  /** Runs `<path> --version` and resolves with what it printed; tests replace it. */
  runVersion?: (path: string, signal: AbortSignal) => Promise<string>;
  /**
   * Called when the update items changed (a new one, a dismissal), or the
   * newest release known, for the change feed.
   */
  onItemsChanged?: () => void;
  /** Milliseconds before the first check; {@link FIRST_CHECK_MS} by default. */
  firstCheckMs?: number;
  /** Milliseconds a check may take; {@link CHECK_DEADLINE_MS} by default. */
  checkDeadlineMs?: number;
  /** Milliseconds before `update.json` that couldn't be written is tried again. */
  saveRetryMs?: number;
  /** Logs what goes wrong; stderr by default. */
  log?: (message: string) => void;
  /**
   * Switches to a verified binary (spec §4.6, Switching): resolves once the
   * start script runs, which then ends this engine. Without it, an install
   * on request is refused with `cannot_switch` and the binary waits.
   */
  switchTo?: (ready: ReadyBinary, context: SwitchContext) => Promise<void>;
  /**
   * The clients of agent runs that a binary wouldn't serve (spec §4.6,
   * Workers' `board` first), `undefined` when there are none. None by default.
   */
  waitingFor?: (ready: ReadyBinary) => WaitingClients | undefined;
}

/** The ids of `stale_release` items begin with this, then the signed version. */
const STALE_ID = "update_failed:stale:";
/**
 * The ids of items for a release refused before its version is known begin
 * with this, then the source's hash and the step. Never anything the server
 * sent: a captive portal's page differs each time.
 */
const SUMS_ID = "update_failed:sums:";
/**
 * The ids of failed-checks items begin with this, then when the item was
 * raised. The record, dismissed or not, stands for the outage: while there
 * is one, also after a restart, no other is raised.
 */
const CHECKS_ID = "update_failed:checks@";

/**
 * The source answers, but has no latest release: none is published yet
 * (spec §4.6). Not one of the failed checks that raise an item.
 */
class NoReleaseError extends TransientUpdateError {
  override name = "NoReleaseError";
}

/** The most bytes `SHA256SUMS` and its signatures may have. */
const SIGNED_LIMIT = MAX_SUMS_BYTES;

export class UpdateService {
  private stateValue: UpdateState = "idle";
  private lastResult: UpdateCheckResult;
  private file: StateFile = { failed: [], items: [] };
  private failedChecks = 0;
  /** The `update_failed` ids an engine that never switches logged instead of raising. */
  private readonly onlyLogged = new Set<string>();
  private ready: ReadyBinary | undefined;
  private available: string | null = null;
  private running: Promise<UpdateCheckResult> | undefined;
  /** Checks, one after the other: only what may wait for a release server goes here. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Writes of `update.json`, one after the other; never waits for the network. */
  private writes: Promise<unknown> = Promise.resolve();
  /** The switch under way still waits for a quiet moment. */
  private waitingQuiet = false;
  /** The ready binary is blocked for a check that would install it by itself, not a request. */
  private blockedByItself = false;
  /** Begins a switch without a request, after the check that found it; for {@link stop}. */
  private switchBegun: Promise<void> | undefined;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** Writes `update.json` again after it couldn't be. */
  private saving: ReturnType<typeof setTimeout> | undefined;
  /**
   * The interval being waited, and when it began (`performance.now()`);
   * `undefined` before the first check.
   */
  private waiting: { from: number; interval: number } | undefined;
  private stopped = false;
  /** Ends the check under way: its deadline passed, or the engine stops. */
  private checking: AbortController | undefined;
  private readonly platform: string;
  private readonly fetcher: ReleaseFetch;
  private readonly now: () => Date;
  private readonly log: (message: string) => void;

  private constructor(private readonly options: UpdateServiceOptions) {
    this.platform = options.platform ?? enginePlatform();
    this.fetcher = options.fetch ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? ((message) => console.warn(message));
    this.lastResult = {
      current: options.version,
      latest: null,
      verified: false,
      would_install: false,
      reason: null,
      message: null,
      checked_at: null,
    };
  }

  /** Loads `update.json` and drops the items that no longer hold. */
  static async open(options: UpdateServiceOptions): Promise<UpdateService> {
    const service = new UpdateService(options);
    await service.load();
    return service;
  }

  /** Starts the checks: the first after a minute, then every interval (spec §4.6). */
  start(): void {
    if (this.timer || this.stopped) return;
    this.checkIn(this.options.firstCheckMs ?? FIRST_CHECK_MS);
  }

  /**
   * Applies a changed `[update] interval` at once (spec §12.5): the next
   * check comes one new interval after the wait began, or now when that has
   * passed. The first check, a minute after the start, stays when it is.
   */
  configChanged(): void {
    if (this.stopped || !this.waiting || this.waiting.interval === this.intervalMs()) return;
    this.waitInterval(this.waiting.from);
  }

  /** Milliseconds until the next scheduled check; `undefined` before the first one. */
  nextCheckInMs(): number | undefined {
    if (!this.waiting) return undefined;
    return Math.max(0, this.waiting.from + this.waiting.interval - performance.now());
  }

  /** Waits one interval, counted from `from`, for the next check. */
  private waitInterval(from: number): void {
    this.waiting = { from, interval: this.intervalMs() };
    this.checkIn(this.nextCheckInMs() ?? 0);
  }

  /**
   * Checks after `ms`, then every interval, with one timer at a time. A
   * delay longer than a timer takes (24.8 days) is waited in parts.
   */
  private checkIn(ms: number): void {
    clearTimeout(this.timer);
    const part = Math.min(ms, MAX_TIMER_MS);
    this.timer = setTimeout(() => {
      if (ms > part) {
        this.checkIn(ms - part);
        return;
      }
      this.waitInterval(performance.now());
      this.check().catch((error) => {
        if (!(error instanceof UpdateStoppedError)) this.log(`update check: ${String(error)}`);
      });
    }, part);
  }

  /**
   * Stops the checks for good. A check under way is given up, its download
   * with it, so the engine's stop never waits for a release server.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.saving);
    this.timer = undefined;
    this.waiting = undefined;
    this.checking?.abort(new UpdateStoppedError());
    await this.running?.catch(() => {});
    await this.queue.catch(() => {});
    await this.switchBegun;
    await this.writes.catch(() => {});
  }

  /** `[update] interval` in milliseconds, as config.toml has it now. */
  intervalMs(): number {
    return durationMs(this.options.config()?.interval ?? CONFIG_DEFAULTS.update.interval);
  }

  channel(): UpdateChannel {
    return this.options.config()?.channel ?? CONFIG_DEFAULTS.update.channel;
  }

  source(): string {
    return this.options.config()?.source ?? DEFAULT_RELEASE_SOURCE;
  }

  /** The last check's result (`GET /v1/engine/update`). */
  result(): UpdateCheckResult {
    return { ...this.lastResult };
  }

  /** The binary verified and waiting for the switch, if any. */
  readyBinary(): ReadyBinary | undefined {
    return this.ready ? { ...this.ready } : undefined;
  }

  /** `GET /v1/health`'s `update`. */
  health(): UpdateHealth {
    return {
      channel: this.channel(),
      can_switch: this.options.canSwitch.ok,
      state: this.waitingQuiet ? "ready" : this.stateValue,
      available: this.available,
      previous: this.file.previous ?? null,
      failed: this.file.failed.map((f) => f.version),
      last: this.file.last ?? null,
    };
  }

  /** The open update items, for the inbox (§11). */
  items(): InboxUpdate[] {
    return this.file.items
      .filter((item) => item.dismissed_at === undefined && this.shows(item))
      .map((item) => ({
        id: item.id,
        kind: item.kind,
        version: item.version,
        reason: item.reason,
        since: item.since,
      }));
  }

  /** Whether `id` is an update item that still holds, dismissed or not. */
  has(id: string): boolean {
    return this.file.items.some((item) => item.id === id && this.shows(item));
  }

  /**
   * Dismisses an open update item; resolves with when it was dismissed, or
   * `undefined` when no open update item has that id. It only changes
   * `update.json`, so it never waits for a check under way.
   */
  async dismiss(id: string, at: Date): Promise<string | undefined> {
    return this.writing(async () => {
      const item = this.file.items.find((i) => i.id === id && this.shows(i));
      if (!item) return undefined;
      if (item.dismissed_at === undefined) {
        item.dismissed_at = at.toISOString();
        try {
          await this.writeState();
        } catch (error) {
          delete item.dismissed_at;
          throw error;
        }
        this.options.onItemsChanged?.();
      }
      return item.dismissed_at;
    });
  }

  /**
   * Checks now (`POST /v1/engine/update/check`, and the scheduled checks):
   * verifies the latest release and, when the engine would install it,
   * downloads and verifies its binary. A check already under way is joined.
   * While a switch is under way nothing is checked, so neither its state nor
   * the binary it installs is touched; it resolves with the last result.
   */
  check(): Promise<UpdateCheckResult> {
    if (this.running) return this.running;
    const run = this.serial(async () => {
      if (this.stateValue === "switching") return this.result();
      const result = await this.runCheck(false);
      if (result.would_install) this.switchByItself();
      return result;
    }).finally(() => {
      this.running = undefined;
    });
    this.running = run;
    return run;
  }

  /**
   * Prepares an install on request (`POST /v1/engine/update`): checks,
   * ignoring the channel and a failed mark, and resolves with the verified
   * binary. Throws an {@link UpdateRefusedError} for what §13.3 answers
   * with a 409, and an {@link UpdateCheckFailedError} when the check failed.
   */
  prepareInstall(): Promise<ReadyBinary> {
    return this.prepare(false);
  }

  /**
   * {@link prepareInstall}; with `begin`, the state is `switching` before
   * another check or install can start.
   */
  private async prepare(begin: boolean): Promise<ReadyBinary> {
    if (!this.options.canSwitch.ok) {
      throw new UpdateRefusedError("cannot_switch", this.options.canSwitch.reason);
    }
    this.refuseWhileSwitching();
    await this.running?.catch(() => {});
    const { result, ready } = await this.serial(async () => {
      // Another install may have begun its switch while this one waited.
      this.refuseWhileSwitching();
      const result = await this.runCheck(true);
      const ready =
        this.ready &&
        result.latest === this.ready.version &&
        // Verified, but agents' clients would be left behind (§4.6).
        result.reason !== "contract_blocked"
          ? { ...this.ready }
          : undefined;
      if (ready && begin) this.stateValue = "switching";
      return { result, ready };
    });
    if (ready) return ready;
    if (
      result.reason === "up_to_date" ||
      result.reason === "pre_release" ||
      result.reason === "stale_release"
    ) {
      throw new UpdateRefusedError(
        "up_to_date",
        result.message ?? `nothing newer than v${this.options.version}`,
        {
          current: this.options.version,
          latest: result.latest,
        },
      );
    }
    if (result.reason === "contract_blocked") {
      throw new UpdateRefusedError("contract_blocked", result.message ?? "workers must update", {
        latest: result.latest,
        workers: result.workers ?? [],
        runs: result.runs ?? [],
      });
    }
    if (result.reason === "check_failed") {
      throw new UpdateCheckFailedError(`the update check failed: ${result.message}`);
    }
    throw new UpdateRefusedError("update_refused", result.message ?? "the release doesn't verify", {
      step: result.reason,
      latest: result.latest,
    });
  }

  private refuseWhileSwitching(): void {
    if (this.stateValue === "switching") {
      throw new UpdateRefusedError("updating", "a switch is already under way");
    }
  }

  /**
   * Installs the newest release on request (`POST /v1/engine/update`):
   * verifies it as {@link prepareInstall} does and begins the switch in the
   * next quiet moment. Resolves with the versions once the switch has begun.
   */
  async install(): Promise<{ from: string; to: string }> {
    const { switchTo } = this.options;
    const ready = await this.prepare(switchTo !== undefined);
    if (!switchTo) {
      throw new UpdateRefusedError(
        "cannot_switch",
        `v${ready.version} is verified and waits at ${ready.path}, but this engine can't switch binaries by itself yet: ` +
          `copy that file and run board engine install --on <node> --bin <the copy>`,
        { ready: ready.version },
      );
    }
    const problem = await this.beginSwitch(ready, false);
    if (problem instanceof ClientsWaitError) {
      throw new UpdateRefusedError("contract_blocked", problem.message, {
        latest: ready.version,
        workers: this.lastResult.workers ?? [],
        runs: this.lastResult.runs ?? [],
      });
    }
    if (problem instanceof UpdateStoppedError) throw problem;
    if (problem !== undefined) {
      throw new UpdateRefusedError("update_refused", problem.message, {
        step: "switch",
        latest: ready.version,
      });
    }
    return { from: this.options.version, to: ready.version };
  }

  /** Begins the switch to the ready binary in the background; the state is `switching` at once. */
  private switchByItself(): void {
    const ready = this.ready;
    if (!this.options.switchTo || !ready || this.stopped) return;
    this.stateValue = "switching";
    this.switchBegun = this.beginSwitch({ ...ready }, true).then(() => {
      this.switchBegun = undefined;
    });
  }

  /**
   * Runs `switchTo` with the state at `switching`; resolves with why it
   * didn't begin, having put the state back and recorded the refusal.
   */
  private async beginSwitch(ready: ReadyBinary, byItself: boolean): Promise<Error | undefined> {
    try {
      await this.options.switchTo?.(ready, {
        phase: (phase) => {
          const waiting = phase === "waiting";
          if (this.waitingQuiet === waiting) return;
          this.waitingQuiet = waiting;
          this.options.onItemsChanged?.();
        },
        recheck: () => {
          const waiting = this.options.waitingFor?.(ready);
          if (waiting) throw new ClientsWaitError(describeWaiting(ready.version, ready, waiting));
        },
      });
      return undefined;
    } catch (thrown) {
      const error = thrown instanceof Error ? thrown : new Error(String(thrown));
      if (error instanceof ClientsWaitError) {
        this.stateValue = "ready";
        await this.checkClients(ready, byItself);
      } else if (!(error instanceof UpdateStoppedError)) {
        await this.switchFailed(ready.version, error.message);
      }
      return error;
    } finally {
      this.waitingQuiet = false;
    }
  }

  /** Records that a switch is about to replace the binary (spec §4.6, step 2). Throws if it can't. */
  async recordSwitch(record: Omit<SwitchRecord, "id">): Promise<void> {
    const id = switchId(record.from, record.to, record.at);
    await this.change((file) => {
      file.switch = { id, ...record };
      file.switching = id;
      file.previous = record.from;
      delete file.switched;
    });
  }

  /**
   * Forgets a switch whose binary was put back, so no later start goes back
   * from it. The state stays `switching` until {@link switchFailed}: the
   * engine doesn't take changes again yet.
   */
  async switchUndone(): Promise<void> {
    if (!unfinishedSwitch(this.file)) return;
    await this.settle((file) => {
      delete file.switching;
      // What was kept is this engine's own binary, moved back into place.
      delete file.previous;
    });
  }

  /**
   * A switch that didn't happen, this engine still running (its start script
   * is missing or didn't do its work): the binary stays ready, and is tried
   * again at the next check. Called once the engine takes changes again, so
   * whoever reads the result finds it running as before. Never rejects.
   */
  async switchFailed(version: string, reason: string): Promise<void> {
    const at = this.now().toISOString();
    const from = this.options.version;
    await this.settle((file) => {
      file.last = { result: "refused", from, to: version, at, reason };
      file.items = withSwitchFailure(file.items, { from, to: version, at, reason });
    });
    this.log(`board-engine: the switch to v${version} didn't happen: ${reason}`);
    this.waitingQuiet = false;
    this.stateValue = this.ready ? "ready" : "idle";
    this.options.onItemsChanged?.();
  }

  /** The switch this engine was started by, while its probation lasts (spec §4.6). */
  probation(): SwitchRecord | undefined {
    const record = unfinishedSwitch(this.file);
    return record?.to === this.options.version ? { ...record } : undefined;
  }

  /**
   * Records that this engine is healthy, which the start script waits for:
   * the switch is done, `update_done` is raised and the version's failed
   * mark goes. Throws when `update.json` can't be written.
   */
  async healthy(): Promise<void> {
    const record = this.probation();
    if (!record) return;
    const at = this.now().toISOString();
    const { version } = this.options;
    await this.change((file) => {
      file.last = { result: "updated", from: record.from, to: version, at, reason: null };
      file.switched = record.id;
      delete file.switching;
      file.failed = file.failed.filter((f) => compareVersions(f.version, version) > 0);
      file.items = [
        ...file.items.filter((item) => !this.spent(item) && item.kind !== "update_done"),
        {
          id: `update_done:v${version}@${at}`,
          kind: "update_done",
          version,
          reason: `the engine was updated from v${record.from} to v${version}`,
          since: at,
          running: version,
        },
      ];
    });
    this.stateValue = "idle";
    this.options.onItemsChanged?.();
  }

  /**
   * Looks again at the clients a blocked binary waits for (spec §4.6): after
   * every node check and whenever a run ends. Once every one is in range it
   * switches, if it was the channel that wanted it; one only asked for waits
   * to be asked for again.
   */
  reconsider(): Promise<void> {
    if (this.stateValue !== "blocked" || this.stopped) return Promise.resolve();
    return this.serial(async () => {
      const { ready } = this;
      if (this.stateValue !== "blocked" || !ready || this.stopped) return;
      const byItself = this.blockedByItself && this.channel() === "stable";
      if (await this.checkClients(ready, this.blockedByItself)) return;
      const { workers: _, runs: __, ...rest } = this.lastResult;
      const failed = this.file.failed.find((f) => f.version === ready.version);
      if (byItself) this.lastResult = { ...rest, would_install: true, reason: null, message: null };
      else if (failed) {
        const message = `v${ready.version} is marked failed: ${failed.reason}`;
        this.lastResult = { ...rest, reason: "marked_failed", message };
      } else {
        const message = this.offMessage(ready.version);
        this.lastResult = { ...rest, reason: "channel_off", message };
      }
      this.options.onItemsChanged?.();
      if (byItself) this.switchByItself();
    });
  }

  /**
   * Whether clients of agent runs hold `ready` back: then the state is
   * `blocked`, the last result names them and `update_available` is open
   * with them; else that item goes, unless dismissed.
   */
  private async checkClients(ready: ReadyBinary, byItself: boolean): Promise<boolean> {
    const waiting = this.options.waitingFor?.(ready);
    const id = `update_available:v${ready.version}:clients`;
    if (!waiting) {
      if (this.stateValue === "blocked") this.stateValue = "ready";
      const open = this.file.items.some((i) => i.id === id && i.dismissed_at === undefined);
      if (open) {
        this.file.items = this.file.items.filter((i) => i.id !== id);
        await this.keep();
        this.options.onItemsChanged?.();
      }
      return false;
    }
    const message = describeWaiting(ready.version, ready, waiting);
    const changed = this.stateValue !== "blocked";
    this.stateValue = "blocked";
    // A request while it waits doesn't undo that the channel wants it.
    this.blockedByItself = byItself || (!changed && this.blockedByItself);
    this.lastResult = {
      ...this.lastResult,
      latest: ready.version,
      verified: true,
      would_install: false,
      reason: "contract_blocked",
      message,
      workers: waiting.workers,
      runs: waiting.runs,
    };
    const item = this.file.items.find((i) => i.id === id);
    if (!item) await this.raise("update_available", id, ready.version, message, this.now());
    else if (item.reason !== message) {
      item.reason = message;
      await this.keep();
      this.options.onItemsChanged?.();
    }
    if (changed) this.options.onItemsChanged?.();
    return true;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  /** Runs `work`, which writes `update.json`, after the writes before it. */
  private writing<T>(work: () => Promise<T>): Promise<T> {
    const next = this.writes.then(work);
    this.writes = next.catch(() => {});
    return next;
  }

  /**
   * Changes `update.json` and only then what the engine says of it, so
   * nobody reads a state that a restart would find otherwise. Rejects, with
   * nothing changed, when it can't be written. `edit` replaces what it
   * changes, never edits the lists or their entries in place.
   */
  private change(edit: (file: StateFile) => void): Promise<void> {
    return this.writing(async () => {
      const next = { ...this.file };
      edit(next);
      await writeUpdateState(this.options.stateFile, next);
      this.file = next;
    });
  }

  /** {@link change} that holds even when it can't be written; it is then written later. */
  private async settle(edit: (file: StateFile) => void): Promise<void> {
    try {
      await this.change(edit);
    } catch (error) {
      edit(this.file);
      this.unsaved(error);
    }
  }

  private async runCheck(force: boolean): Promise<UpdateCheckResult> {
    if (this.stopped) throw new UpdateStoppedError();
    const checking = new AbortController();
    this.checking = checking;
    const limit = this.options.checkDeadlineMs ?? CHECK_DEADLINE_MS;
    const deadline = setTimeout(
      () =>
        checking.abort(
          new TransientUpdateError(`the check took longer than ${Math.round(limit / 1000)} s`),
        ),
      limit,
    );
    const before = this.stateValue;
    if (before !== "ready" && before !== "blocked") this.stateValue = "checking";
    const at = this.now();
    const known = this.known();
    let result: UpdateCheckResult;
    try {
      result = await this.checkRelease(force, at, checking.signal);
      this.failedChecks = 0;
      // A refused SHA256SUMS (a captive portal's page) isn't a check that succeeded.
      if (result.verified) await this.endOutage();
    } catch (error) {
      if (this.stopped) throw new UpdateStoppedError();
      // The network, or this machine: a full disk, an unwritable folder.
      // Either says nothing about the release, and is tried again.
      result = await this.checkFailed(error, at);
    } finally {
      clearTimeout(deadline);
      this.checking = undefined;
      if (this.stateValue === "checking" || this.stateValue === "downloading") {
        this.stateValue = this.ready ? "ready" : "idle";
      }
    }
    this.lastResult = result;
    // The views name the update state even when no item changed (§4.6).
    if (this.known() !== known) this.options.onItemsChanged?.();
    return result;
  }

  /** What the views show of the update besides its items: the newest release and the failed ones. */
  private known(): string {
    return JSON.stringify([this.available, this.file.failed.map((f) => f.version)]);
  }

  private async checkRelease(
    force: boolean,
    at: Date,
    signal: AbortSignal,
  ): Promise<UpdateCheckResult> {
    const source = this.source();
    const current = this.options.version;
    const base = { current, checked_at: at.toISOString() };
    let release: VerifiedRelease;
    try {
      release = await this.latestRelease(source, signal).catch((error) => {
        if (!(error instanceof ReleaseError)) throw error;
        // A release published between the requests pairs one release's
        // SHA256SUMS with the other's signature: fetch both once more.
        return this.latestRelease(source, signal);
      });
    } catch (error) {
      if (!(error instanceof ReleaseError)) throw error;
      // The version isn't known before the signature is: the item is raised
      // once per source and step, until a release from there verifies.
      const key = sha256Hex(new TextEncoder().encode(source)).slice(0, 16);
      await this.raise(
        "update_failed",
        `${SUMS_ID}${key}:${error.check}`,
        null,
        `the latest release at ${source} was refused (${error.check}): ${error.message}`,
        at,
      );
      return {
        ...base,
        latest: null,
        verified: false,
        would_install: false,
        reason: error.check,
        message: error.message,
      };
    }
    const latest = release.version;
    const verified = { ...base, latest, verified: true };
    await this.forgetDismissedRefusals();
    if (isPrerelease(latest) && compareVersions(latest, current) > 0) {
      // Never offered or installed (§4.6), whatever the server calls it; a
      // release already found, and its download, stay. One signed long ago is
      // still a sign of a frozen source.
      await this.staleSigns(release, source, at);
      return {
        ...verified,
        would_install: false,
        reason: "pre_release",
        message: `v${latest} is a pre-release, which engines don't install`,
      };
    }
    await this.clearStaleBefore(latest);
    await this.removeOldDownloads(latest);
    const stale = await this.staleSigns(release, source, at);
    const order = compareVersions(latest, current);
    if (order <= 0) {
      this.available = null;
      if (stale) {
        return { ...verified, would_install: false, reason: "stale_release", message: stale };
      }
      return {
        ...verified,
        would_install: false,
        reason: "up_to_date",
        message: `v${current} is the newest release`,
      };
    }
    this.available = latest;
    const failed = this.file.failed.find((f) => f.version === latest);
    // The mark is about switching to it: an engine that never switches still names the release.
    if (failed && !force && this.options.canSwitch.ok) {
      return {
        ...verified,
        would_install: false,
        reason: "marked_failed",
        message: `v${latest} is marked failed: ${failed.reason}`,
      };
    }
    const asset = engineAsset(this.platform);
    if (!release.sums.has(asset)) {
      const message = `v${latest} has no engine for ${this.platform} (${SUMS_NAME} doesn't list ${asset})`;
      if (this.options.canSwitch.ok) {
        await this.raise("update_failed", `update_failed:v${latest}:platform`, latest, message, at);
      } else {
        await this.raise(
          "update_available",
          `update_available:v${latest}`,
          latest,
          `v${latest} is available, but ${SUMS_NAME} lists no engine for ${this.platform}`,
          at,
        );
      }
      return { ...verified, would_install: false, reason: "missing_asset", message };
    }
    if (!force && this.channel() === "off") {
      await this.raise(
        "update_available",
        `update_available:v${latest}`,
        latest,
        `v${latest} is available; ${this.offMessage(latest)}`,
        at,
      );
      return {
        ...verified,
        would_install: false,
        reason: "channel_off",
        message: this.offMessage(latest),
      };
    }
    if (!this.options.canSwitch.ok) {
      await this.raise(
        "update_available",
        `update_available:v${latest}`,
        latest,
        `v${latest} is available; ${this.options.canSwitch.reason}`,
        at,
      );
      return {
        ...verified,
        would_install: false,
        reason: "cannot_switch",
        message: this.options.canSwitch.reason,
      };
    }
    try {
      if (!(await this.keepDownloaded(release, asset, signal))) {
        await this.download(release, asset, source, signal);
      }
      await this.forgetRefusal(latest);
    } catch (error) {
      if (!(error instanceof ReleaseError)) throw error;
      await this.markFailed(latest, error, at);
      return { ...verified, would_install: false, reason: error.check, message: error.message };
    }
    const ready = this.ready;
    if (ready && (await this.checkClients(ready, !force))) {
      return { ...this.lastResult, ...base };
    }
    return { ...verified, would_install: true, reason: null, message: null };
  }

  /**
   * A version whose binary verifies now: the mark of an earlier refusal
   * goes, and its item (spec §4.6). A mark for a rollback stays until the
   * version is installed.
   */
  private async forgetRefusal(version: string): Promise<void> {
    const mark = this.file.failed.find((f) => f.version === version);
    if (!mark || mark.rolled_back) return;
    this.file.failed = this.file.failed.filter((f) => f !== mark);
    const step = mark.reason.split(":")[0];
    this.file.items = this.file.items.filter(
      (item) => item.id !== `update_failed:v${version}:${step}`,
    );
    await this.keep();
    this.options.onItemsChanged?.();
  }

  /** Fetches and verifies the latest release's `SHA256SUMS` and signature. */
  private async latestRelease(source: string, signal: AbortSignal): Promise<VerifiedRelease> {
    const load = (name: string) =>
      fetchSmall(this.fetcher, latestUrl(source, name), name, SIGNED_LIMIT, signal);
    const sums = await load(SUMS_NAME);
    if (!sums) {
      throw new NoReleaseError(
        `no release published yet (${latestUrl(source, SUMS_NAME)}: no such file)`,
      );
    }
    return verifyRelease({
      keys: this.options.keys,
      load: async (name) => (name === SUMS_NAME ? sums : load(name)),
    });
  }

  /** What the `off` channel leaves to the person. */
  private offMessage(latest: string): string {
    return this.options.canSwitch.ok
      ? `the channel is off: board engine update installs v${latest}`
      : `the channel is off, and ${this.options.canSwitch.reason}`;
  }

  /**
   * Whether this release's binary is already in its temporary file, from an
   * earlier check or before a restart. It is verified again, against the
   * `SHA256SUMS` just verified; a file that isn't it is deleted.
   */
  private async keepDownloaded(
    release: VerifiedRelease,
    asset: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const path = downloadPath(this.options.binDir, release.version);
    const known = this.ready?.version === release.version ? this.ready : undefined;
    let ready: ReadyBinary;
    let size: number;
    try {
      size = (await stat(path)).size;
    } catch {
      this.ready = undefined;
      return false; // none there (or a folder the download will say it can't use)
    }
    try {
      if (size > MAX_ASSET_BYTES) throw new Error(`${path} is too large`);
      checkAsset(release, asset, new Uint8Array(await readFile(path)));
      const sha256 = release.sums.get(asset) as string;
      if (known?.sha256 === sha256) ready = known;
      else {
        await chmod(path, 0o755);
        const range = await this.tryVersion(path, release.version, signal);
        ready = { version: release.version, path, sha256, ...range };
      }
    } catch {
      signal.throwIfAborted();
      this.ready = undefined;
      await rm(path, { force: true });
      return false;
    }
    this.ready = ready;
    // Still blocked until the clients are looked at again.
    if (this.stateValue !== "blocked") this.stateValue = "ready";
    return true;
  }

  /**
   * Deletes the downloads nothing waits for: of versions this engine has
   * reached, and of ones a newer release supersedes.
   */
  private async removeOldDownloads(latest: string): Promise<void> {
    let names: string[];
    try {
      names = await readdir(this.options.binDir);
    } catch {
      return; // no such folder: nothing was downloaded
    }
    for (const name of names) {
      const version = downloadVersion(name);
      if (version === undefined) continue;
      if (
        compareVersions(version, this.options.version) > 0 &&
        compareVersions(version, latest) >= 0
      ) {
        continue;
      }
      try {
        await rm(join(this.options.binDir, name), { force: true });
        if (this.ready?.version === version) {
          this.ready = undefined;
          if (this.stateValue === "ready" || this.stateValue === "blocked") {
            this.stateValue = "checking";
          }
        }
      } catch (error) {
        this.log(`board-engine: can't delete the old download ${name}: ${String(error)}`);
      }
    }
  }

  /**
   * Downloads the release's binary to its temporary file and verifies it
   * (spec §4.6, Trust steps 3 and 4). On any failure the file is deleted.
   */
  private async download(
    release: VerifiedRelease,
    asset: string,
    source: string,
    signal: AbortSignal,
  ): Promise<void> {
    const path = downloadPath(this.options.binDir, release.version);
    this.stateValue = "downloading";
    await mkdir(this.options.binDir, { recursive: true });
    let range: { contract: number; min_contract: number };
    try {
      const found = await fetchToFile(
        this.fetcher,
        releaseUrl(source, release.version, asset),
        asset,
        MAX_ASSET_BYTES,
        path,
        0o755,
        signal,
      );
      if (!found) {
        throw new ReleaseError(
          "missing_asset",
          `${releaseUrl(source, release.version, asset)}: no such file`,
        );
      }
      await chmod(path, 0o755);
      checkAsset(release, asset, new Uint8Array(await readFile(path)));
      range = await this.tryVersion(path, release.version, signal);
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    const sha256 = release.sums.get(asset) as string;
    this.ready = { version: release.version, path, sha256, ...range };
    this.stateValue = "ready";
  }

  /**
   * Runs the downloaded binary with `--version` (spec §4.6, Trust step 4);
   * resolves with the contracts it serves.
   */
  private async tryVersion(
    path: string,
    version: string,
    signal: AbortSignal,
  ): Promise<{ contract: number; min_contract: number }> {
    let printed: string;
    try {
      printed = await abortable((this.options.runVersion ?? runVersion)(path, signal), signal);
    } catch (error) {
      // Given up, not refused: it says nothing about the binary.
      signal.throwIfAborted();
      throw new ReleaseError(
        "version_try",
        `${path} --version didn't run: ${error instanceof Error ? error.message : error}`,
      );
    }
    const line = printed.split("\n")[0] ?? "";
    const parsed = parseEngineVersionLine(line);
    if (!parsed || parsed.version !== version) {
      throw new ReleaseError(
        "version_try",
        `${path} --version printed ${JSON.stringify(line.trim())}, ` +
          `not "${version} contract <min>-<contract> data-format <n>"`,
      );
    }
    return { contract: parsed.contract, min_contract: parsed.min_contract };
  }

  private async checkFailed(error: unknown, at: Date): Promise<UpdateCheckResult> {
    const message = error instanceof Error ? error.message : String(error);
    this.log(`board-engine: the update check failed: ${message}`);
    if (error instanceof NoReleaseError) {
      // The source answered, so whatever failed before is over.
      this.failedChecks = 0;
      await this.endOutage();
    } else {
      this.failedChecks += 1;
    }
    if (
      this.failedChecks === FAILED_CHECKS_FOR_ITEM &&
      !this.file.items.some((item) => item.id.startsWith(CHECKS_ID))
    ) {
      await this.raise(
        "update_failed",
        `${CHECKS_ID}${at.toISOString()}`,
        null,
        `${FAILED_CHECKS_FOR_ITEM} update checks in a row failed: ${message}`,
        at,
      );
    }
    return {
      current: this.options.version,
      latest: null,
      verified: false,
      would_install: false,
      reason: "check_failed",
      message,
      checked_at: at.toISOString(),
    };
  }

  /**
   * The signs of a frozen source (spec §4.6): a verified release older than
   * the running release, or signed more than 90 days ago. Raises
   * `stale_release` once per signed version; returns the reason, if any.
   */
  private async staleSigns(
    release: VerifiedRelease,
    source: string,
    at: Date,
  ): Promise<string | undefined> {
    const current = this.options.version;
    const older = compareVersions(release.version, current) < 0 && isRelease(current);
    const age = at.getTime() - Date.parse(release.date);
    const old = age > STALE_RELEASE_MS;
    if (!older && !old) return undefined;
    const why = older
      ? `the newest release it serves, v${release.version} (${release.date}), is older than the running v${current}`
      : `the newest release it serves, v${release.version}, was signed ${release.date}, more than 90 days ago`;
    const message =
      `stale_release: ${source}: ${why}. If newer releases exist, ` +
      "the source or the network is serving an old one.";
    await this.raise(
      "update_failed",
      `${STALE_ID}v${release.version}`,
      release.version,
      message,
      at,
    );
    return message;
  }

  /** A newer release that verifies clears the `stale_release` items of older ones. */
  private async clearStaleBefore(version: string): Promise<void> {
    const before = this.file.items.length;
    this.file.items = this.file.items.filter(
      (item) =>
        !(
          item.id.startsWith(STALE_ID) &&
          item.version !== null &&
          compareVersions(item.version, version) < 0
        ),
    );
    if (this.file.items.length !== before) {
      await this.keep();
      this.options.onItemsChanged?.();
    }
  }

  /**
   * A release that verifies ends a refusal before the version was known: one
   * the person dismissed is forgotten, so a later refusal is raised again.
   * An open one stays until dismissed or a later update succeeds.
   */
  private async forgetDismissedRefusals(): Promise<void> {
    const kept = this.file.items.filter(
      (item) => !(item.id.startsWith(SUMS_ID) && item.dismissed_at !== undefined),
    );
    if (kept.length === this.file.items.length) return;
    this.file.items = kept;
    await this.keep();
  }

  /** Checks succeed again: the failed-checks item goes, and with it its dismissal. */
  private async endOutage(): Promise<void> {
    const ended = this.file.items.filter((item) => item.id.startsWith(CHECKS_ID));
    if (ended.length === 0) return;
    this.file.items = this.file.items.filter((item) => !ended.includes(item));
    await this.keep();
    if (ended.some((item) => item.dismissed_at === undefined)) this.options.onItemsChanged?.();
  }

  private async markFailed(version: string, error: ReleaseError, at: Date): Promise<void> {
    const reason = `${error.check}: ${error.message}`;
    this.file.failed = [
      ...this.file.failed.filter((f) => f.version !== version),
      { version, reason, at: at.toISOString() },
    ];
    await this.keep();
    await this.raise(
      "update_failed",
      `update_failed:v${version}:${error.check}`,
      version,
      `v${version} was refused (${error.check}): ${error.message}`,
      at,
    );
  }

  /**
   * Raises an update item, once per id: an id seen before (open, dismissed
   * or resolved but kept) isn't raised again. Every item goes through here,
   * so here an engine that never switches raises `update_available` and
   * nothing else (spec §4.6); it logs the rest, once per id.
   */
  private async raise(
    kind: UpdateInboxKind,
    id: string,
    version: string | null,
    reason: string,
    at: Date,
  ): Promise<void> {
    if (kind !== "update_available" && !this.options.canSwitch.ok) {
      if (!this.onlyLogged.has(id)) this.log(`board-engine: ${reason}`);
      this.onlyLogged.add(id);
      return;
    }
    if (this.file.items.some((item) => item.id === id)) return;
    this.file.items.push({
      id,
      kind,
      version,
      reason,
      since: at.toISOString(),
      running: this.options.version,
    });
    await this.keep();
    if (kind === "update_failed") this.log(`board-engine: ${reason}`);
    this.options.onItemsChanged?.();
  }

  /**
   * Whether an item still holds (spec §4.6). One about a newer release goes
   * once an engine of that version or newer runs; an `update_failed` without
   * a version, or for a frozen source, once a later update succeeded, so a
   * newer engine runs than the one that raised it; `update_done` after 24 h.
   */
  private holds(item: StoredItem): boolean {
    const current = this.options.version;
    if (item.kind === "update_done") {
      return this.now().getTime() - Date.parse(item.since) < UPDATE_DONE_MS;
    }
    if (item.version !== null && !item.id.startsWith(STALE_ID)) {
      return compareVersions(item.version, current) > 0;
    }
    return item.running === undefined || compareVersions(current, item.running) <= 0;
  }

  /**
   * Whether an item is one of this engine's: it holds, and it isn't an
   * `update_failed` that an engine which switches left in the same
   * `update.json` for one that never does (spec §4.6).
   */
  private shows(item: StoredItem): boolean {
    if (item.kind === "update_failed" && !this.options.canSwitch.ok) return false;
    return this.holds(item);
  }

  /**
   * Whether a resolved item's record can go: not a frozen source's, which
   * may be seen again unchanged and would raise it anew.
   */
  private spent(item: StoredItem): boolean {
    return !this.holds(item) && !item.id.startsWith(STALE_ID);
  }

  private async load(): Promise<void> {
    this.file = await readUpdateState(this.options.stateFile, this.log);
    const before = JSON.stringify(this.file);
    const { version } = this.options;
    const record = unfinishedSwitch(this.file);
    const switched = this.probation();
    if (switched) {
      // Nothing is checked, and nothing dropped, until this engine is healthy.
      this.stateValue = "switching";
      // For a way back that begins without the script that started this one.
      await this.settle((file) => {
        file.switch = { ...switched, ran: true };
      });
      return;
    }
    // A version put there by hand meanwhile: neither side of the switch.
    if (record && record.from !== version) delete this.file.switching;
    if (this.file.previous !== undefined) {
      const kept = await stat(previousPath(this.options.binDir)).then(
        () => true,
        () => false,
      );
      if (!kept) delete this.file.previous;
    }
    // Installed by now, however it got there (spec §4.6).
    this.file.failed = this.file.failed.filter((f) => compareVersions(f.version, version) > 0);
    this.file.items = this.file.items.filter((item) => !this.spent(item));
    if (JSON.stringify(this.file) !== before) await this.keep();
  }

  /**
   * Saves what a check found. A disk that can't take it mustn't lose the
   * item with it: it stays open in memory, and a later save writes it.
   */
  private async keep(): Promise<void> {
    try {
      await this.writing(() => this.writeState());
    } catch (error) {
      this.unsaved(error);
    }
  }

  /** `update.json` couldn't be written: says so, and tries again until it can. */
  private unsaved(error: unknown): void {
    this.log(`board-engine: can't write ${this.options.stateFile}: ${String(error)}`);
    clearTimeout(this.saving);
    if (this.stopped) return;
    this.saving = setTimeout(() => void this.keep(), this.options.saveRetryMs ?? SAVE_RETRY_MS);
    this.saving.unref?.();
  }

  /** Writes `update.json`; only inside {@link writing}. */
  private async writeState(): Promise<void> {
    await writeUpdateState(this.options.stateFile, this.file);
  }
}

/** A release version: SemVer without a pre-release, and not a checkout's `0.0.0`. */
export function isRelease(version: string): boolean {
  return /^\d+\.\d+\.\d+$/.test(version) && version !== "0.0.0";
}

/**
 * A build from a `v*` tag, a pre-release's included: not a checkout's
 * build, which reports the package's `0.0.0` (`bun run build:binaries`
 * without `--tag`) or runs from source.
 */
export function isReleaseBuild(version: string): boolean {
  return /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) && version !== "0.0.0";
}

/**
 * Runs `<path> --version`, with a time limit; resolves with its standard
 * output. Killed when `signal` aborts.
 */
export async function runVersion(path: string, signal?: AbortSignal): Promise<string> {
  const child = Bun.spawn([path, "--version"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    killSignal: "SIGKILL",
    ...(signal ? { signal } : {}),
  });
  // The limit covers the output too: a process it started may hold the pipes.
  const limit = new AbortController();
  const timer = setTimeout(() => {
    child.kill();
    limit.abort(new Error(`it didn't end within ${VERSION_TRY_MS / 1000} s`));
  }, VERSION_TRY_MS);
  const [stdout, stderr, code] = await abortable(
    Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]),
    limit.signal,
  ).finally(() => clearTimeout(timer));
  if (code !== 0) {
    throw new Error(`exit code ${code}${stderr.trim() ? `: ${stderr.trim().split("\n")[0]}` : ""}`);
  }
  return stdout;
}

/**
 * `path` with its folder's symlinks resolved, as `process.execPath` has them.
 * The file itself isn't followed: a link in its place isn't what `install` put there.
 */
function inRealFolder(path: string): string {
  try {
    return join(realpathSync(dirname(path)), basename(path));
  } catch {
    return path; // no such folder
  }
}

/**
 * Whether this engine may switch its binary by itself (spec §4.6, Which
 * engines update themselves): a release build, started by the start script
 * `board engine install` writes (it names the update rules it follows),
 * from the binary `install` put in `binDir`. Any other engine checks but
 * never switches.
 */
export function switchAbility(options: {
  version: string;
  env: Record<string, string | undefined>;
  execPath: string;
  binDir: string;
}): SwitchAbility {
  if (!isReleaseBuild(options.version)) {
    return {
      ok: false,
      reason: `this engine (v${options.version}) isn't a release build, so it never switches by itself`,
    };
  }
  const rules = Number(options.env[UPDATE_RULES_ENV] ?? "0");
  if (!(rules >= UPDATE_RULES)) {
    return {
      ok: false,
      reason:
        "this engine wasn't started by a start script that can switch binaries. To update by hand: " +
        `download ${engineAsset(enginePlatform())} from the release, check it ` +
        "(docs/release-signing.md) and run board engine install --on <node> --bin <file>, which " +
        "also writes the start script that lets the engine update itself",
    };
  }
  const installed = join(options.binDir, "board-engine");
  if (inRealFolder(options.execPath) !== inRealFolder(installed)) {
    return {
      ok: false,
      reason: `this engine runs from ${options.execPath}, not ${installed} where board engine install puts it`,
    };
  }
  return { ok: true };
}
