/**
 * The page and the engine's version (§4.6). The engine serves the page, so
 * a page always matches the engine it came from; one left open across an
 * update reloads itself when its feed reconnects to an engine of another
 * version, or when the engine refuses its contract.
 */
import { BOARD_CONTRACT, CONTRACT_HEADER } from "@herdr-board/core";

/** The header every request names the page's contract in. */
export const CONTRACT_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  [CONTRACT_HEADER]: String(BOARD_CONTRACT),
});

/**
 * A reload for the version waits this long after the last one, so a page
 * can't reload in a loop; one asked for sooner is postponed, not dropped.
 */
export const RELOAD_GUARD_MS = 30_000;

export interface VersionIo {
  /** The engine's version from `/v1/health`, or null if it couldn't be read. */
  health: () => Promise<string | null>;
  reload: () => void;
  /** When the page last reloaded itself for the version (ms since the epoch), if it did. */
  lastReload: () => number | null;
  setLastReload: (at: number) => void;
  now: () => number;
  /** Runs `run` after `ms` milliseconds. */
  schedule: (run: () => void, ms: number) => void;
}

export class VersionWatch {
  /** The version of the engine the page came from, once read. */
  private version: string | null = null;
  /** A reload is postponed until the guard has passed. */
  private postponed = false;

  constructor(private readonly io: VersionIo) {}

  /** A feed connection is up: the first one learns the version, later ones compare. */
  async connected(first: boolean): Promise<void> {
    const version = await this.io.health();
    if (version === null) return;
    if (first || this.version === null) {
      this.version = version;
      return;
    }
    if (version !== this.version) this.reload();
  }

  /** The engine refused the page's contract: the page is from another version. */
  mismatch(): void {
    this.reload();
  }

  private reload(): void {
    const last = this.io.lastReload();
    const now = this.io.now();
    if (last !== null && now - last < RELOAD_GUARD_MS) {
      if (this.postponed) return;
      this.postponed = true;
      this.io.schedule(
        () => {
          this.postponed = false;
          this.reload();
        },
        last + RELOAD_GUARD_MS - now,
      );
      return;
    }
    this.io.setLastReload(now);
    this.io.reload();
  }
}

const RELOAD_KEY = "herdr-board.version-reload";

/** A watch on the browser's `fetch`, `location` and session storage. */
export function browserVersionWatch(): VersionWatch {
  return new VersionWatch({
    health: async () => {
      try {
        const response = await fetch("/v1/health", {
          credentials: "same-origin",
          headers: CONTRACT_HEADERS,
        });
        if (!response.ok) return null;
        const body = (await response.json()) as { version?: unknown };
        return typeof body.version === "string" ? body.version : null;
      } catch {
        return null;
      }
    },
    reload: () => window.location.reload(),
    lastReload: () => {
      try {
        const value = Number(window.sessionStorage.getItem(RELOAD_KEY));
        return Number.isFinite(value) && value > 0 ? value : null;
      } catch {
        return null;
      }
    },
    setLastReload: (at) => {
      try {
        window.sessionStorage.setItem(RELOAD_KEY, String(at));
      } catch {
        // No storage: the guard holds for this page only.
      }
    },
    now: () => Date.now(),
    schedule: (run, ms) => {
      window.setTimeout(run, ms);
    },
  });
}
