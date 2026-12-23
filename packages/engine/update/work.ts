/**
 * The engine's own work around a switch (spec §4.6): the parts that act by
 * themselves (the run tracker, the dispatcher, the scheduler…), started in
 * order and stopped for a switch. A part that doesn't start once the engine
 * takes changes again is tried until it does, and `/v1/health` names it: an
 * engine that says it was updated, or that a switch was undone, must not
 * quietly do half its work.
 */
import type { StoppedPart } from "@herdr-board/core";

/** How long before the parts that didn't start are tried again. */
export const PART_RETRY_MS = 10_000;

export interface EnginePart {
  /** As `/v1/health` names it, such as `dispatcher`. */
  name: string;
  /** May be called again after it failed, or after `stop`. */
  start(): void | Promise<void>;
  stop(): Promise<void>;
  /**
   * The parts after it start only once it runs, and it goes on during a
   * switch: runs are reconciled before new ones start (§7.8).
   */
  first?: boolean;
}

export interface EnginePartsOptions {
  log: (message: string) => void;
  retryMs?: number;
}

export class EngineParts {
  private readonly running = new Set<EnginePart>();
  private readonly failing = new Map<EnginePart, string>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** The starts under way, so {@link stop} never runs next to them. */
  private starting: Promise<void> = Promise.resolve();
  private held = false;

  constructor(
    private readonly parts: readonly EnginePart[],
    private readonly options: EnginePartsOptions,
  ) {}

  /** The parts that should run and don't, with why, for `/v1/health`. */
  problems(): StoppedPart[] {
    return [...this.failing].map(([part, message]) => ({ part: part.name, message }));
  }

  /** Starts every part, at the engine's start: the first that fails ends it. */
  async start(): Promise<void> {
    for (const part of this.parts) {
      await part.start();
      this.running.add(part);
    }
  }

  /** Starts the parts that don't run. Never rejects: those that fail are tried again. */
  resume(): Promise<void> {
    this.held = false;
    this.starting = this.starting.then(() => this.startMissing());
    return this.starting;
  }

  /** Stops the parts for a switch, except a `first` one; resolves once their work is done. */
  hold(): Promise<void> {
    return this.stopParts(this.parts.filter((part) => !part.first));
  }

  /** Stops every part, the `first` ones last. */
  async stop(): Promise<void> {
    await this.hold();
    await this.stopParts(this.parts.filter((part) => part.first));
  }

  private async stopParts(parts: readonly EnginePart[]): Promise<void> {
    this.held = true;
    clearTimeout(this.timer);
    await this.starting;
    // Every one is waited for, also when one fails: a part mustn't be
    // started again while it still stops.
    const results = await Promise.allSettled(
      parts.map(async (part) => {
        this.running.delete(part);
        this.failing.delete(part);
        await part.stop();
      }),
    );
    for (const result of results) if (result.status === "rejected") throw result.reason;
  }

  private async startMissing(): Promise<void> {
    clearTimeout(this.timer);
    for (const part of this.parts) {
      if (this.held) return;
      if (this.running.has(part)) continue;
      try {
        await part.start();
        this.running.add(part);
        if (this.failing.delete(part)) this.options.log(`board-engine: the ${part.name} runs now`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (this.failing.get(part) !== message) {
          this.options.log(`board-engine: can't start the ${part.name}, trying again: ${message}`);
        }
        this.failing.set(part, message);
        if (part.first) break;
      }
    }
    if (this.failing.size === 0 || this.held) return;
    this.timer = setTimeout(() => void this.resume(), this.options.retryMs ?? PART_RETRY_MS);
    this.timer.unref?.();
  }
}
