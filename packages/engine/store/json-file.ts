/**
 * One JSON file the engine keeps (§5.1): read once at the start, and written
 * before a change holds, so what the engine answers is what is on disk. An
 * invalid file is reported and never written over (§5.6).
 */
import { readFile } from "node:fs/promises";
import { writeFileAtomic } from "./atomic.ts";
import { isNotFound } from "./keys.ts";

interface Schema<T> {
  safeParse(
    value: unknown,
  ):
    | { success: true; data: T }
    | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
}

/** A change refused because the file on disk can't be used. */
export class UnusableFileError extends Error {
  override readonly name = "UnusableFileError";
  constructor(
    readonly file: string,
    why: string,
  ) {
    super(`${file} ${why}; fix or remove it and restart the engine`);
  }
}

export class JsonFile<T> {
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    private readonly path: string,
    /** The file's name in messages, such as `runtime/paused.json`. */
    readonly file: string,
    private current: T,
    /** Why the file can't be used; `undefined` when it can. */
    readonly invalid: string | undefined,
  ) {}

  /** Reads the file; a missing one holds `empty`, and so does one that can't be used. */
  static async load<T>(
    path: string,
    file: string,
    schema: Schema<T>,
    empty: T,
  ): Promise<JsonFile<T>> {
    try {
      const parsed = schema.safeParse(JSON.parse(await readFile(path, "utf8")));
      if (parsed.success) return new JsonFile(path, file, parsed.data, undefined);
      const issue = parsed.error.issues[0];
      const field = issue?.path.map(String).join(".");
      const why = `is invalid (${field ? `${field}: ` : ""}${issue?.message ?? "unexpected"})`;
      return new JsonFile(path, file, empty, why);
    } catch (error) {
      if (isNotFound(error)) return new JsonFile(path, file, empty, undefined);
      return new JsonFile(path, file, empty, `can't be read (${(error as Error).message})`);
    }
  }

  get value(): T {
    return this.current;
  }

  /** Throws {@link UnusableFileError} when the file can't be written. */
  requireUsable(): void {
    if (this.invalid !== undefined) throw new UnusableFileError(this.file, this.invalid);
  }

  /** Changes the file in turn; the change holds once it is written. Resolves with whether it changed. */
  change(next: (value: T) => T): Promise<boolean> {
    const result = this.queue.then(async () => {
      this.requireUsable();
      const value = next(this.current);
      if (JSON.stringify(value) === JSON.stringify(this.current)) return false;
      await writeFileAtomic(this.path, `${JSON.stringify(value, null, 2)}\n`);
      this.current = value;
      return true;
    });
    this.queue = result.catch(() => {});
    return result;
  }
}
