/**
 * The projects' chats (§5.1, §9.3): `runtime/chats/<project>/<id>.json` (the
 * chat) and `<id>.jsonl` (its messages, one per line), mode `0600` and never
 * in git: a chat is a conversation, not the project's state.
 *
 * An invalid file goes to the engine's status and is never written over nor
 * deleted (§5.6): its chat isn't there until the person fixed it. They may
 * change, replace or remove the files at any time, so {@link Chats.look}
 * reads those that changed again, and every write and delete looks first.
 */
import { chmod, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  CHAT_ID_PATTERN,
  type ChatMessage,
  ChatMessageSchema,
  type ChatRecord,
  ChatRecordSchema,
  ID_PATTERN,
} from "@herdr-board/core";
import { writeFileAtomic } from "./atomic.ts";
import { isNotFound } from "./keys.ts";

/** Only the engine's user reads what the person typed into a chat. */
const CHAT_FILE_MODE = 0o600;
const CHAT_DIR_MODE = 0o700;

/** A chat with its messages, oldest first. */
export interface StoredChat {
  record: ChatRecord;
  messages: readonly ChatMessage[];
}

/** What is wrong with a chat's file, by its path under `runtime/chats/`. */
export interface ChatProblem {
  path: string;
  message: string;
}

interface InvalidChat {
  project: string;
  problem: ChatProblem;
}

/** What {@link Chats.look} found: the chat, what is wrong with its files, or neither when they are gone. */
export interface ChatLook {
  chat?: StoredChat | undefined;
  problem?: ChatProblem | undefined;
}

/** A chat's two files as last read or written: each one's identity, size and time. */
interface Seen {
  record: string;
  messages: string;
}

export class Chats {
  private readonly loaded = new Map<string, StoredChat>();
  private readonly invalid = new Map<string, InvalidChat>();
  private readonly seen = new Map<string, Seen>();
  /** Every write runs here, one at a time. */
  private queue: Promise<unknown> = Promise.resolve();

  private constructor(
    /** `runtime/chats`. */
    private readonly root: string,
    /** Called after a chat or its messages changed, for the change feed. */
    private readonly onChange: (project: string, id: string) => void,
  ) {}

  /** Reads every chat; a missing folder holds none. */
  static async load(
    root: string,
    onChange: (project: string, id: string) => void = () => {},
  ): Promise<Chats> {
    const chats = new Chats(root, onChange);
    for (const project of await names(root)) {
      if (!ID_PATTERN.test(project)) continue;
      const ids = new Set(
        (await names(join(root, project))).flatMap((name) => {
          const id = name.replace(/\.jsonl?$/, "");
          return id !== name && CHAT_ID_PATTERN.test(id) ? [id] : [];
        }),
      );
      for (const id of ids) {
        // A copy in another project's folder doesn't hide the chat itself.
        if (!chats.loaded.has(id)) await chats.read(project, id);
      }
    }
    return chats;
  }

  /** The files that can't be used, and why. */
  problems(): ChatProblem[] {
    return [...this.invalid.values()].map((i) => i.problem);
  }

  /** Every chat's id, also of those that can't be read. */
  ids(): string[] {
    return [...this.loaded.keys(), ...this.invalid.keys()];
  }

  /** Every chat that could be read. */
  all(): StoredChat[] {
    return [...this.loaded.values()];
  }

  /** A project's chats, newest first. */
  list(project: string): StoredChat[] {
    return this.all()
      .filter((c) => c.record.project === project)
      .sort(
        (a, b) =>
          Date.parse(b.record.created) - Date.parse(a.record.created) ||
          (a.record.id < b.record.id ? 1 : -1),
      );
  }

  /** The chat as last read; {@link look} reads what changed on disk first. */
  get(id: string): StoredChat | undefined {
    return this.loaded.get(id);
  }

  /** What is wrong with the chat's files, as last read. */
  problemOf(id: string): ChatProblem | undefined {
    return this.invalid.get(id)?.problem;
  }

  /** The chat as its files are now: the person may have fixed, broken, replaced or removed them. */
  look(id: string): Promise<ChatLook> {
    return this.serial(async () => {
      await this.refresh(id);
      return { chat: this.loaded.get(id), problem: this.problemOf(id) };
    });
  }

  /** Whether a chat has the id, also one that can't be read. */
  has(id: string): boolean {
    return this.loaded.has(id) || this.invalid.has(id);
  }

  create(record: ChatRecord, messages: readonly ChatMessage[] = []): Promise<StoredChat> {
    return this.serial(async () => {
      if (this.has(record.id)) throw new Error(`chat ${record.id} exists already`);
      return this.put({ record, messages }, true);
    });
  }

  /**
   * Changes a chat in one turn: `change` gets it as it is and returns what
   * changes, or `undefined` to leave it. `undefined` when there is no such
   * chat, or its files can't be used (any more).
   */
  update(
    id: string,
    change: (chat: StoredChat) => Partial<StoredChat> | undefined,
  ): Promise<StoredChat | undefined> {
    return this.serial(async () => {
      await this.refresh(id);
      const current = this.loaded.get(id);
      if (current === undefined) return undefined;
      const next = change(current);
      if (next === undefined) return current;
      return this.put({ ...current, ...next }, next.messages !== undefined);
    });
  }

  /**
   * Deletes a chat's files; its messages first, so none stay behind without
   * their chat. Files that can't be used are the person's to fix or remove:
   * they stay, both of them, and what is wrong with them is returned.
   */
  remove(id: string): Promise<ChatProblem | undefined> {
    return this.serial(async () => {
      await this.refresh(id);
      const project = this.loaded.get(id)?.record.project;
      if (project === undefined) return this.problemOf(id);
      const [record, messages] = this.paths(project, id);
      await rm(messages, { force: true });
      await rm(record, { force: true });
      this.loaded.delete(id);
      this.seen.delete(id);
      this.onChange(project, id);
      return undefined;
    });
  }

  /** Deletes every chat of a deleted project, also those whose files can't be used. */
  removeProject(project: string): Promise<void> {
    return this.serial(async () => {
      await rm(join(this.root, project), { recursive: true, force: true });
      for (const [id, chat] of this.loaded) {
        if (chat.record.project === project) this.loaded.delete(id);
      }
      for (const [id, chat] of this.invalid) if (chat.project === project) this.invalid.delete(id);
    });
  }

  /** Resolves once the writes under way are done. */
  async written(): Promise<void> {
    await this.queue.catch(() => {});
  }

  private paths(project: string, id: string): [record: string, messages: string] {
    return [join(this.root, project, `${id}.json`), join(this.root, project, `${id}.jsonl`)];
  }

  private async put(chat: StoredChat, withMessages: boolean): Promise<StoredChat> {
    const record = ChatRecordSchema.parse(chat.record);
    const messages = withMessages
      ? chat.messages.map((m) => ChatMessageSchema.parse(m))
      : chat.messages;
    const [recordPath, messagesPath] = this.paths(record.project, record.id);
    const dir = join(this.root, record.project);
    await mkdir(dir, { recursive: true, mode: CHAT_DIR_MODE });
    if (withMessages) {
      const lines = messages.map((m) => `${JSON.stringify(m)}\n`).join("");
      await writeFileAtomic(messagesPath, lines, CHAT_FILE_MODE);
    }
    await writeFileAtomic(recordPath, `${JSON.stringify(record, null, 2)}\n`, CHAT_FILE_MODE);
    const stored = { record, messages };
    this.loaded.set(record.id, stored);
    const before = this.seen.get(record.id);
    this.seen.set(record.id, {
      record: await identity(recordPath),
      // Not written, so a change of it since the last look isn't missed.
      messages: withMessages || !before ? await identity(messagesPath) : before.messages,
    });
    this.onChange(record.project, record.id);
    return stored;
  }

  /** Reads a chat's files again if they changed, or were invalid; finds one put (back) by hand. */
  private async refresh(id: string): Promise<void> {
    if (!CHAT_ID_PATTERN.test(id)) return;
    const loaded = this.loaded.get(id);
    const invalid = this.invalid.get(id);
    const known = loaded?.record.project ?? invalid?.project;
    if (known !== undefined) {
      if (loaded !== undefined) {
        const [record, messages] = await Promise.all(this.paths(known, id).map(identity));
        const seen = this.seen.get(id);
        if (seen?.record === record && seen?.messages === messages) return;
      }
      await this.read(known, id);
    }
    if (!this.has(id)) {
      for (const project of await names(this.root)) {
        if (!ID_PATTERN.test(project) || project === known) continue;
        const files = await Promise.all(this.paths(project, id).map(identity));
        if (files.every((file) => file === NO_FILE)) continue;
        await this.read(project, id);
        if (this.loaded.has(id)) break;
      }
    }
    if (
      this.loaded.get(id) !== loaded ||
      this.invalid.get(id)?.problem.message !== invalid?.problem.message
    ) {
      const project = this.loaded.get(id)?.record.project ?? this.invalid.get(id)?.project;
      this.onChange((known ?? project) as string, id);
    }
  }

  /**
   * Reads one chat's files into {@link loaded}, or notes what is wrong with
   * them; without files there it is in neither.
   */
  private async read(project: string, id: string): Promise<void> {
    const [recordPath, messagesPath] = this.paths(project, id);
    // Taken before reading: a change meanwhile is read at the next look.
    this.seen.set(id, {
      record: await identity(recordPath),
      messages: await identity(messagesPath),
    });
    this.loaded.delete(id);
    this.invalid.delete(id);
    const fail = (file: string, message: string) => {
      this.invalid.set(id, { project, problem: { path: `${project}/${file}`, message } });
    };
    let text: string | undefined;
    let lines: string | undefined;
    try {
      text = await readPrivate(recordPath);
      lines = await readPrivate(messagesPath);
    } catch (error) {
      fail(`${id}.json`, `the chat can't be read: ${(error as Error).message}`);
      return;
    }
    if (text === undefined) {
      if (lines !== undefined) fail(`${id}.jsonl`, `it has no chat: ${id}.json is missing`);
      return;
    }
    const record = parse(text, ChatRecordSchema);
    if (!record.ok) {
      fail(`${id}.json`, `the chat is invalid: ${record.message}`);
      return;
    }
    if (record.value.id !== id || record.value.project !== project) {
      fail(`${id}.json`, "the chat is invalid: its id and project must be its file's and folder's");
      return;
    }
    const messages: ChatMessage[] = [];
    for (const [i, line] of (lines ?? "").split("\n").entries()) {
      if (line.trim() === "") continue;
      const message = parse(line, ChatMessageSchema);
      const last = messages.at(-1)?.seq ?? 0;
      if (!message.ok || message.value.seq <= last) {
        const why = message.ok ? "its seq must be higher than the one before" : message.message;
        fail(`${id}.jsonl`, `line ${i + 1} is invalid: ${why}`);
        return;
      }
      messages.push(message.value);
    }
    this.loaded.set(id, { record: record.value, messages });
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.queue.catch(() => {}).then(work);
    this.queue = result.catch(() => {});
    return result;
  }
}

function parse<T>(
  text: string,
  schema: {
    safeParse(
      value: unknown,
    ):
      | { success: true; data: T }
      | { success: false; error: { issues: { path: PropertyKey[]; message: string }[] } };
  },
): { ok: true; value: T } | { ok: false; message: string } {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return { ok: false, message: `it isn't JSON (${(error as Error).message})` };
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  const issue = parsed.error.issues[0];
  const field = issue?.path.map(String).join(".");
  return { ok: false, message: `${field ? `${field}: ` : ""}${issue?.message ?? "not a chat"}` };
}

const NO_FILE = "none";

/** What tells a file from the one that was there before: its inode, size and time; {@link NO_FILE} without one. */
async function identity(path: string): Promise<string> {
  try {
    const { ino, size, mtimeNs } = await stat(path, { bigint: true });
    return `${ino} ${size} ${mtimeNs}`;
  } catch (error) {
    // Anything else is told when it is read.
    return isNotFound(error) ? NO_FILE : `? ${(error as NodeJS.ErrnoException).code}`;
  }
}

/** A file's text, making it readable by the engine's user only; `undefined` when it is missing. */
async function readPrivate(path: string): Promise<string | undefined> {
  try {
    const text = await readFile(path, "utf8");
    await chmod(path, CHAT_FILE_MODE);
    return text;
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function names(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if (isNotFound(error) || (error as NodeJS.ErrnoException).code === "ENOTDIR") return [];
    throw error;
  }
}
