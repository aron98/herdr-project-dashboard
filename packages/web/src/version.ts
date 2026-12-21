/**
 * The page and the engine's version (§4.6). The engine serves the page, so
 * a page always matches the engine it came from; one left open across an
 * update reloads itself when its feed reconnects to an engine of another
 * version, or when the engine refuses its contract. The page's own version
 * is the one the engine stamped into its HTML (`<meta name="board-version">`),
 * so an engine that changed between serving the page and its first feed
 * connection is noticed too.
 */
import { BOARD_CONTRACT, CONTRACT_HEADER } from "@herdr-board/core/version";

/** The header every request names the page's contract in. */
export const CONTRACT_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  [CONTRACT_HEADER]: String(BOARD_CONTRACT),
});

/**
 * A reload for the version waits this long after the last one, so a page
 * can't reload in a loop; one asked for sooner is postponed, not dropped.
 */
export const RELOAD_GUARD_MS = 30_000;

/**
 * Reloads in a row for a refused contract (4426) before the page stops and
 * says so: the engine serves a page of its own contract, so a reloaded page
 * that is still refused won't be helped by reloading again.
 */
export const MAX_MISMATCH_RELOADS = 3;

/** What the page says when reloading didn't bring one the engine takes (§4.6). */
export const STUCK_MESSAGE =
  "This page is from another version of the board, and reloading it didn't help. " +
  "Close it and open the board again; if this stays, the engine is serving a page it doesn't accept.";

/** The meta element the engine names its version in (`VERSION_META` in `bundle.ts`). */
const VERSION_META = "board-version";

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
  /** How many reloads in a row were for a refused contract. */
  mismatchReloads: () => number;
  setMismatchReloads: (count: number) => void;
  /** The page has reloaded {@link MAX_MISMATCH_RELOADS} times and is still refused. */
  stuck: () => void;
}

export class VersionWatch {
  /** The version of the engine the page came from: its HTML's, else the first one read. */
  private version: string | null;
  /** A reload is postponed until the guard has passed. */
  private postponed = false;
  /** The reload asked for (or postponed) is for a refused contract. */
  private forMismatch = false;
  private saidStuck = false;

  /** `version` is the one the page was served with, if its HTML names it. */
  constructor(
    private readonly io: VersionIo,
    version: string | null = null,
  ) {
    this.version = version;
  }

  /**
   * A feed connection is up: the engine took the page's contract, so the
   * count of reloads for a refused one starts over. Then the engine's version
   * is compared with the page's (learnt here if its HTML didn't name it).
   */
  async connected(): Promise<void> {
    if (this.io.mismatchReloads() !== 0) this.io.setMismatchReloads(0);
    const version = await this.io.health();
    if (version === null) return;
    if (this.version === null) {
      this.version = version;
      return;
    }
    if (version !== this.version) this.reload();
  }

  /** The engine refused the page's contract: the page is from another version. */
  mismatch(): void {
    this.forMismatch = true;
    this.reload();
  }

  private reload(): void {
    if (this.forMismatch && this.io.mismatchReloads() >= MAX_MISMATCH_RELOADS) {
      if (!this.saidStuck) {
        this.saidStuck = true;
        this.io.stuck();
      }
      return;
    }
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
    if (this.forMismatch) this.io.setMismatchReloads(this.io.mismatchReloads() + 1);
    this.io.setLastReload(now);
    this.io.reload();
  }
}

/** The version the engine stamped into the page's HTML, if it did. */
export function pageVersion(doc: Pick<Document, "querySelector">): string | null {
  const content = doc.querySelector(`meta[name="${VERSION_META}"]`)?.getAttribute("content");
  return content ? content : null;
}

const RELOAD_KEY = "herdr-board.version-reload";
const MISMATCH_KEY = "herdr-board.contract-reloads";

/**
 * A watch on the browser's `fetch`, `location` and session storage; `stuck`
 * is called when reloading no longer helps.
 */
export function browserVersionWatch(stuck: () => void): VersionWatch {
  return new VersionWatch(
    {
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
      mismatchReloads: () => {
        try {
          const value = Number(window.sessionStorage.getItem(MISMATCH_KEY));
          return Number.isInteger(value) && value > 0 ? value : 0;
        } catch {
          return 0;
        }
      },
      setMismatchReloads: (count) => {
        try {
          window.sessionStorage.setItem(MISMATCH_KEY, String(count));
        } catch {
          // No storage: each page load counts from nothing, and the reload guard still holds.
        }
      },
      stuck,
    },
    pageVersion(document),
  );
}
