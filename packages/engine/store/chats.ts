/**
 * The projects' chats (§5.1, §9.3): `runtime/chats/<project>/<id>.json` (the
 * chat) and `<id>.jsonl` (its messages, one per line), mode `0600` and never
 * in git: a chat is a conversation, not the project's state.
 *
 * An invalid file goes to the engine's status and is never written over
 * (§5.6): its chat isn't there until the person fixed or removed it, which
 * is looked at again whenever the chat is asked for.
 */
import { chmod, mkdir, readdir, readFile, rm } from "node:fs/promises";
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

export class Chats {
  private readonly loaded = new Map<string, StoredChat>();
  private readonly invalid = new Map<string, InvalidChat>();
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
      for (const id of ids) await chats.read(project, id);
    }
    return chats;
  }

  /** The files that can't be used, and why. */
  problems(): ChatProblem[] {
    return [...this.invalid.values()].map((i) => i.problem);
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

  get(id: string): StoredChat | undefined {
    return this.loaded.get(id);
  }

  /** What is wrong with a chat's file, reading it again first: the person may have fixed it. */
  async problemOf(id: string): Promise<ChatProblem | undefined> {
    const known = this.invalid.get(id);
    if (known === undefined) return undefined;
    await this.serial(async () => {
      if (this.invalid.has(id)) await this.read(known.project, id);
    });
    return this.invalid.get(id)?.problem;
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
   * changes, or `undefined` to leave it. `undefined` when there is no such chat.
   */
  update(
    id: string,
    change: (chat: StoredChat) => Partial<StoredChat> | undefined,
  ): Promise<StoredChat | undefined> {
    return this.serial(async () => {
      const current = this.loaded.get(id);
      if (current === undefined) return undefined;
      const next = change(current);
      if (next === undefined) return current;
      return this.put({ ...current, ...next }, next.messages !== undefined);
    });
  }

  /** Deletes a chat's files; its messages first, so none stay behind without their chat. */
  remove(id: string): Promise<void> {
    return this.serial(async () => {
      const project = this.loaded.get(id)?.record.project ?? this.invalid.get(id)?.project;
      if (project === undefined) return;
      const [record, messages] = this.paths(project, id);
      await rm(messages, { force: true });
      await rm(record, { force: true });
      this.loaded.delete(id);
      this.invalid.delete(id);
      this.onChange(project, id);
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
    this.onChange(record.project, record.id);
    return stored;
  }

  /** Reads one chat's files into {@link loaded}, or notes what is wrong with them. */
  private async read(project: string, id: string): Promise<void> {
    const [recordPath, messagesPath] = this.paths(project, id);
    this.invalid.delete(id);
    const fail = (file: string, message: string) => {
      this.loaded.delete(id);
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
