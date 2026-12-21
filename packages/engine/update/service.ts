/**
 * The update check (spec §4.6): the engine checks its channel one minute
 * after it starts to listen and then every `[update] interval`, verifies the
 * latest release's signed `SHA256SUMS`, and, when the release is newer and
 * the engine installs by itself, downloads its platform's binary to a
 * temporary file next to the running one, checks its SHA-256 and the
 * version it prints, and keeps it ready for the switch (M13.4). Everything
 * that goes wrong raises an inbox item and never touches the running
 * binary.
 *
 * What it remembers across restarts (the versions marked failed, its inbox
 * items and their dismissals) is in `~/.local/state/herdr-board/update.json`,
 * not the data folder: it is the node's, as the binary is. Keys it doesn't
 * know are kept, for the switch's records.
 */
import { chmod, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  CONFIG_DEFAULTS,
  compareVersions,
  durationMs,
  type InboxUpdate,
  parseVersionLine,
  type UpdateChannel,
  type UpdateConfig,
  type UpdateHealth,
  type UpdateInboxKind,
} from "@herdr-board/core";
import {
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

/** The engine first checks this long after it starts to listen (spec §4.6). */
export const FIRST_CHECK_MS = 60_000;
/** This many failed checks in a row raise `update_failed` (spec §4.6). */
export const FAILED_CHECKS_FOR_ITEM = 3;
/** A release signed longer ago than this is a sign of a frozen source (spec §4.6). */
export const STALE_RELEASE_MS = 90 * 86_400_000;
/** How long the new binary has to print its version (spec §4.6, Trust step 4). */
export const VERSION_TRY_MS = 10_000;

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

/** `~/.local/state/herdr-board/update.json`. */
export function defaultUpdateStateFile(home: string): string {
  return join(home, ".local", "state", "herdr-board", "update.json");
}

/** What the update is doing (`GET /v1/health`'s `update.state`, §13.3). */
export type UpdateState = UpdateHealth["state"];

/** Why the engine doesn't install the latest release (§13.3). */
export type UpdateReason =
  | "channel_off"
  | "marked_failed"
  | "cannot_switch"
  | "up_to_date"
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
}

/** Whether this engine may switch its binary by itself (spec §4.6, Which engines update themselves). */
export type SwitchAbility = { ok: true } | { ok: false; reason: string };

/** A request to install (`POST /v1/engine/update`) the engine refuses: a 409 with this code (§13.3). */
export class UpdateRefusedError extends Error {
  override name = "UpdateRefusedError";
  constructor(
    readonly code: "up_to_date" | "cannot_switch" | "update_refused" | "updating",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

/** A binary verified and waiting for the switch. */
export interface ReadyBinary {
  version: string;
  path: string;
}

interface StoredItem {
  id: string;
  kind: UpdateInboxKind;
  version: string | null;
  reason: string;
  since: string;
  dismissed_at?: string;
}

interface FailedMark {
  version: string;
  reason: string;
  at: string;
}

interface StateFile {
  failed: FailedMark[];
  items: StoredItem[];
  [other: string]: unknown;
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
  runVersion?: (path: string) => Promise<string>;
  /** Called when the update items changed (a new one, a dismissal), for the change feed. */
  onItemsChanged?: () => void;
  /** Milliseconds before the first check; {@link FIRST_CHECK_MS} by default. */
  firstCheckMs?: number;
  /** Logs what goes wrong; stderr by default. */
  log?: (message: string) => void;
  /**
   * Switches to a verified binary (spec §4.6, Switching; M13.4). Without
   * it, an install on request is refused with `cannot_switch` and the
   * binary waits.
   */
  switchTo?: (ready: ReadyBinary) => Promise<void>;
}

/** The release names this engine uses from `SHA256SUMS`. */
const SIGNED_LIMIT = MAX_SUMS_BYTES;

export class UpdateService {
  private stateValue: UpdateState = "idle";
  private lastResult: UpdateCheckResult;
  private file: StateFile = { failed: [], items: [] };
  private failedChecks = 0;
  private ready: ReadyBinary | undefined;
  private available: string | null = null;
  private running: Promise<UpdateCheckResult> | undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private firstTimer: ReturnType<typeof setTimeout> | undefined;
  private intervalTimer: ReturnType<typeof setInterval> | undefined;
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
    if (this.firstTimer || this.intervalTimer) return;
    this.firstTimer = setTimeout(() => {
      this.firstTimer = undefined;
      void this.check().catch((error) => this.log(`update check: ${String(error)}`));
      this.intervalTimer = setInterval(() => {
        void this.check().catch((error) => this.log(`update check: ${String(error)}`));
      }, this.intervalMs());
    }, this.options.firstCheckMs ?? FIRST_CHECK_MS);
  }

  /** Stops the checks and waits for one under way. */
  async stop(): Promise<void> {
    if (this.firstTimer) clearTimeout(this.firstTimer);
    if (this.intervalTimer) clearInterval(this.intervalTimer);
    this.firstTimer = undefined;
    this.intervalTimer = undefined;
    await this.running?.catch(() => {});
    await this.queue.catch(() => {});
  }

  /** `[update] interval` in milliseconds, as it was when the checks started. */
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
      state: this.stateValue,
      available: this.available,
      previous: null,
      failed: this.file.failed.map((f) => f.version),
      last: null,
    };
  }

  /** The open update items, for the inbox (§11). */
  items(): InboxUpdate[] {
    return this.file.items
      .filter((item) => item.dismissed_at === undefined && this.holds(item))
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
    return this.file.items.some((item) => item.id === id && this.holds(item));
  }

  /**
   * Dismisses an open update item; resolves with when it was dismissed, or
   * `undefined` when no open update item has that id.
   */
  async dismiss(id: string, at: Date): Promise<string | undefined> {
    return this.serial(async () => {
      const item = this.file.items.find((i) => i.id === id && this.holds(i));
      if (!item) return undefined;
      if (item.dismissed_at === undefined) {
        item.dismissed_at = at.toISOString();
        await this.save();
        this.options.onItemsChanged?.();
      }
      return item.dismissed_at;
    });
  }

  /**
   * Checks now (`POST /v1/engine/update/check`, and the scheduled checks):
   * verifies the latest release and, when the engine would install it,
   * downloads and verifies its binary. A check already under way is joined.
   */
  check(): Promise<UpdateCheckResult> {
    if (this.running) return this.running;
    const run = this.serial(() => this.runCheck(false)).finally(() => {
      this.running = undefined;
    });
    this.running = run;
    return run;
  }

  /**
   * Prepares an install on request (`POST /v1/engine/update`): checks,
   * ignoring the channel and a failed mark, and resolves with the verified
   * binary. Throws an {@link UpdateRefusedError} for what §13.3 answers
   * with a 409.
   */
  async prepareInstall(): Promise<ReadyBinary> {
    if (!this.options.canSwitch.ok) {
      throw new UpdateRefusedError("cannot_switch", this.options.canSwitch.reason);
    }
    if (this.stateValue === "switching") {
      throw new UpdateRefusedError("updating", "a switch is already under way");
    }
    await this.running?.catch(() => {});
    const result = await this.serial(() => this.runCheck(true));
    if (this.ready && result.latest === this.ready.version) return { ...this.ready };
    if (result.reason === "up_to_date" || result.reason === "stale_release") {
      throw new UpdateRefusedError(
        "up_to_date",
        result.message ?? `nothing newer than v${this.options.version}`,
        {
          current: this.options.version,
          latest: result.latest,
        },
      );
    }
    throw new UpdateRefusedError("update_refused", result.message ?? "the release doesn't verify", {
      step: result.reason,
      latest: result.latest,
    });
  }

  /**
   * Installs the newest release on request (`POST /v1/engine/update`):
   * verifies it as {@link prepareInstall} does and begins the switch.
   * Resolves with the versions once the switch has begun.
   */
  async install(): Promise<{ from: string; to: string }> {
    const ready = await this.prepareInstall();
    if (!this.options.switchTo) {
      throw new UpdateRefusedError(
        "cannot_switch",
        `v${ready.version} is verified and waits at ${ready.path}, but this engine doesn't switch binaries yet`,
        { ready: ready.version },
      );
    }
    this.stateValue = "switching";
    try {
      await this.options.switchTo(ready);
    } catch (error) {
      this.stateValue = this.ready ? "ready" : "idle";
      throw error;
    }
    return { from: this.options.version, to: ready.version };
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => {});
    return next;
  }

  private async runCheck(force: boolean): Promise<UpdateCheckResult> {
    const before = this.stateValue;
    if (before !== "ready" && before !== "blocked") this.stateValue = "checking";
    const at = this.now();
    let result: UpdateCheckResult;
    try {
      result = await this.checkRelease(force, at);
      this.failedChecks = 0;
    } catch (error) {
      if (!(error instanceof TransientUpdateError)) throw error;
      result = await this.checkFailed(error, at);
    } finally {
      if (this.stateValue === "checking" || this.stateValue === "downloading") {
        this.stateValue = this.ready ? "ready" : "idle";
      }
    }
    this.lastResult = result;
    return result;
  }

  private async checkRelease(force: boolean, at: Date): Promise<UpdateCheckResult> {
    const source = this.source();
    const current = this.options.version;
    const base = { current, checked_at: at.toISOString() };
    let sumsBytes: Uint8Array | undefined;
    let release: VerifiedRelease;
    try {
      sumsBytes = await fetchSmall(
        this.fetcher,
        latestUrl(source, SUMS_NAME),
        SUMS_NAME,
        SIGNED_LIMIT,
      );
      if (!sumsBytes) {
        // No release to read yet, or a source that serves none: a failed check.
        throw new TransientUpdateError(`${latestUrl(source, SUMS_NAME)}: no such file`);
      }
      const sums = sumsBytes;
      release = await verifyRelease({
        keys: this.options.keys,
        load: async (name) =>
          name === SUMS_NAME
            ? sums
            : fetchSmall(this.fetcher, latestUrl(source, name), name, SIGNED_LIMIT),
      });
    } catch (error) {
      if (!(error instanceof ReleaseError)) throw error;
      // The version isn't known before the signature is: the item is raised
      // once per SHA256SUMS refused.
      const key = sumsBytes ? sha256Hex(sumsBytes).slice(0, 16) : "none";
      await this.raise(
        "update_failed",
        `update_failed:sums:${key}:${error.check}`,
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
    await this.clearStaleBefore(latest);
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
    if (failed && !force) {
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
      await this.raise("update_failed", `update_failed:v${latest}:platform`, latest, message, at);
      return { ...verified, would_install: false, reason: "missing_asset", message };
    }
    if (!force && this.channel() === "off") {
      await this.raise(
        "update_available",
        `update_available:v${latest}`,
        latest,
        `v${latest} is available; the channel is off, so board engine update installs it`,
        at,
      );
      return {
        ...verified,
        would_install: false,
        reason: "channel_off",
        message: `the channel is off: board engine update installs v${latest}`,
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
    if (this.ready?.version === latest) {
      return { ...verified, would_install: true, reason: null, message: null };
    }
    try {
      await this.download(release, asset, source);
    } catch (error) {
      if (!(error instanceof ReleaseError)) throw error;
      await this.markFailed(latest, error, at);
      return { ...verified, would_install: false, reason: error.check, message: error.message };
    }
    return { ...verified, would_install: true, reason: null, message: null };
  }

  /**
   * Downloads the release's binary to its temporary file and verifies it
   * (spec §4.6, Trust steps 3 and 4). On any failure the file is deleted.
   */
  private async download(release: VerifiedRelease, asset: string, source: string): Promise<void> {
    const path = downloadPath(this.options.binDir, release.version);
    if (this.ready) {
      await rm(this.ready.path, { force: true });
      this.ready = undefined;
    }
    this.stateValue = "downloading";
    await mkdir(this.options.binDir, { recursive: true });
    try {
      const found = await fetchToFile(
        this.fetcher,
        releaseUrl(source, release.version, asset),
        asset,
        MAX_ASSET_BYTES,
        path,
        0o755,
      );
      if (!found) {
        throw new ReleaseError(
          "missing_asset",
          `${releaseUrl(source, release.version, asset)}: no such file`,
        );
      }
      await chmod(path, 0o755);
      checkAsset(release, asset, new Uint8Array(await readFile(path)));
      await this.tryVersion(path, release.version);
    } catch (error) {
      await rm(path, { force: true });
      throw error;
    }
    this.ready = { version: release.version, path };
    this.stateValue = "ready";
  }

  /** Runs the downloaded binary with `--version` (spec §4.6, Trust step 4). */
  private async tryVersion(path: string, version: string): Promise<void> {
    let printed: string;
    try {
      printed = await (this.options.runVersion ?? runVersion)(path);
    } catch (error) {
      throw new ReleaseError(
        "version_try",
        `${path} --version didn't run: ${error instanceof Error ? error.message : error}`,
      );
    }
    const line = printed.split("\n")[0] ?? "";
    const parsed = parseVersionLine(line);
    if (!parsed || parsed.version !== version) {
      throw new ReleaseError(
        "version_try",
        `${path} --version printed ${JSON.stringify(line.trim())}, not v${version}`,
      );
    }
  }

  private async checkFailed(error: TransientUpdateError, at: Date): Promise<UpdateCheckResult> {
    this.failedChecks += 1;
    if (this.failedChecks === FAILED_CHECKS_FOR_ITEM) {
      await this.raise(
        "update_failed",
        `update_failed:checks@${at.toISOString()}`,
        null,
        `${FAILED_CHECKS_FOR_ITEM} update checks in a row failed: ${error.message}`,
        at,
      );
    }
    return {
      current: this.options.version,
      latest: null,
      verified: false,
      would_install: false,
      reason: "check_failed",
      message: error.message,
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
      `update_failed:stale:v${release.version}`,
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
          item.id.startsWith("update_failed:stale:") &&
          item.version !== null &&
          compareVersions(item.version, version) < 0
        ),
    );
    if (this.file.items.length !== before) {
      await this.save();
      this.options.onItemsChanged?.();
    }
  }

  private async markFailed(version: string, error: ReleaseError, at: Date): Promise<void> {
    const reason = `${error.check}: ${error.message}`;
    this.file.failed = [
      ...this.file.failed.filter((f) => f.version !== version),
      { version, reason, at: at.toISOString() },
    ];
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
   * or resolved but kept) isn't raised again.
   */
  private async raise(
    kind: UpdateInboxKind,
    id: string,
    version: string | null,
    reason: string,
    at: Date,
  ): Promise<void> {
    if (this.file.items.some((item) => item.id === id)) return;
    this.file.items.push({ id, kind, version, reason, since: at.toISOString() });
    await this.save();
    if (kind === "update_failed") this.log(`board-engine: ${reason}`);
    this.options.onItemsChanged?.();
  }

  /** Whether an item still holds: `update_available` until an engine of that version or newer runs. */
  private holds(item: StoredItem): boolean {
    if (item.kind === "update_available" && item.version !== null) {
      return compareVersions(item.version, this.options.version) > 0;
    }
    return true;
  }

  private async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.options.stateFile, "utf8");
    } catch {
      return;
    }
    try {
      const parsed = JSON.parse(text) as Partial<StateFile>;
      this.file = {
        ...parsed,
        failed: Array.isArray(parsed.failed) ? parsed.failed.filter(isFailedMark) : [],
        items: Array.isArray(parsed.items) ? parsed.items.filter(isStoredItem) : [],
      };
    } catch (error) {
      this.log(
        `board-engine: ${this.options.stateFile} is not valid JSON, starting afresh: ${error}`,
      );
      return;
    }
    const before = this.file.items.length;
    this.file.items = this.file.items.filter((item) => this.holds(item));
    if (this.file.items.length !== before) await this.save();
  }

  private async save(): Promise<void> {
    const path = this.options.stateFile;
    await mkdir(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.file, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, path);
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

function isFailedMark(value: unknown): value is FailedMark {
  const v = value as FailedMark;
  return (
    typeof v === "object" &&
    v !== null &&
    typeof v.version === "string" &&
    typeof v.reason === "string" &&
    typeof v.at === "string"
  );
}

function isStoredItem(value: unknown): value is StoredItem {
  const v = value as StoredItem;
  return (
    typeof v === "object" &&
    v !== null &&
    typeof v.id === "string" &&
    (v.kind === "update_available" || v.kind === "update_failed" || v.kind === "update_done") &&
    (v.version === null || typeof v.version === "string") &&
    typeof v.reason === "string" &&
    typeof v.since === "string"
  );
}

/** Runs `<path> --version`, with a time limit; resolves with its standard output. */
export async function runVersion(path: string): Promise<string> {
  const child = Bun.spawn([path, "--version"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: VERSION_TRY_MS,
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    throw new Error(`exit code ${code}${stderr.trim() ? `: ${stderr.trim().split("\n")[0]}` : ""}`);
  }
  return stdout;
}

/** The variable the start script names the update rules it follows in (spec §4.6). */
export const UPDATE_RULES_ENV = "BOARD_ENGINE_UPDATE_RULES";
/** The update rules this engine follows; a start script naming fewer predates them. */
export const UPDATE_RULES = 1;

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
        "this engine wasn't started by a start script that updates it: run board engine install --on <node> once",
    };
  }
  const installed = join(options.binDir, "board-engine");
  if (options.execPath !== installed) {
    return {
      ok: false,
      reason: `this engine runs from ${options.execPath}, not ${installed} where board engine install puts it`,
    };
  }
  return { ok: true };
}
