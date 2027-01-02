/**
 * Project chats (§9.3, §13.4): `board chat <project>` is the project's chat
 * in a plain terminal; `list`, `end`, `rename` and `delete` are the person's
 * other actions, and `board chat reply` is the chat agent's answer, with its
 * run token.
 */
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { clearLine, createInterface, cursorTo } from "node:readline";
import type { ChatDetail, ChatMessage, ChatView, OpenChat } from "@herdr-board/core";
import { parseArgs, positionals, UsageError } from "../args.ts";
import { CliError, EngineClient } from "../client.ts";
import type { ChatInput, CliContext } from "../context.ts";
import { print, table } from "./board.ts";

export const CHAT_USAGE = `Usage: board chat <project> [--new] [--chat <id>]
       board chat list <project>
       board chat end <id>
       board chat rename <id> "<title>"
       board chat delete <id>
       board chat reply "<text>" | --file <path>

board chat <project> goes on in the project's open chat, or opens one, and
shows its messages as they come. Each line you type is a message; end a line
with \\ to go on in the next. ctrl+d leaves the chat open, /end ends it.

  --new         Open a new chat; refused while one is open
  --chat <id>   Go on in this chat; an ended one is reopened

delete ends an open chat first; the drafts it proposed stay. reply is for the
chat's agent, in its run. For a project named like a subcommand, write
board chat -- <project>.`;

export async function chatCommand(argv: readonly string[], context: CliContext): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub === "list") return chatList(rest, context);
  if (sub === "end") return chatEnd(rest, context);
  if (sub === "rename") return chatRename(rest, context);
  if (sub === "delete") return chatDelete(rest, context);
  if (sub === "reply") return chatReply(rest, context);
  return chatTalk(argv, context);
}

const path = (id: string) => `/v1/chats/${encodeURIComponent(id)}`;
const listPath = (project: string) => `/v1/projects/${encodeURIComponent(project)}/chats`;

async function chatList(argv: readonly string[], context: CliContext): Promise<number> {
  const [project] = positionals(parseArgs(argv, {}), ["the project"], CHAT_USAGE);
  const client = await EngineClient.connect(context);
  const answer = await client.get<{ chats: ChatView[] }>(listPath(project as string));
  const rows = answer.chats.map((c) => [
    c.id,
    c.open ? (c.agent ?? "waits") : "ended",
    c.updated,
    plain(c.problem === undefined ? c.title : `${c.title} (${c.problem})`),
  ]);
  print(
    context,
    answer,
    rows.length === 0 ? ["No chats"] : table(["ID", "STATE", "UPDATED", "TITLE"], rows),
  );
  return 0;
}

async function chatEnd(argv: readonly string[], context: CliContext): Promise<number> {
  const [id] = positionals(parseArgs(argv, {}), ["the chat's id"], CHAT_USAGE);
  const client = await EngineClient.connect(context);
  const answer = await client.post<{ chat: ChatView }>(`${path(id as string)}/end`);
  print(context, answer, [`Ended chat ${answer.chat.id}`]);
  return 0;
}

async function chatRename(argv: readonly string[], context: CliContext): Promise<number> {
  const [id, title] = positionals(
    parseArgs(argv, {}),
    ["the chat's id", "the new title"],
    CHAT_USAGE,
  );
  const client = await EngineClient.connect(context);
  const answer = await client.patch<{ chat: ChatView }>(path(id as string), { title });
  print(context, answer, [`Renamed chat ${answer.chat.id} to ${answer.chat.title}`]);
  return 0;
}

async function chatDelete(argv: readonly string[], context: CliContext): Promise<number> {
  const [id] = positionals(parseArgs(argv, {}), ["the chat's id"], CHAT_USAGE);
  const client = await EngineClient.connect(context);
  const answer = await client.call<{ id: string }>("DELETE", path(id as string));
  print(context, answer, [`Deleted chat ${answer.id}`]);
  return 0;
}

async function chatReply(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { file: "path" });
  const file = args.strings.get("file");
  const [given] = positionals(args, file === undefined ? ["the reply's text"] : [], CHAT_USAGE);
  const id = context.env.BOARD_CHAT;
  if (!id) throw new CliError("BOARD_CHAT isn't set: only a chat's own agent replies in it");
  let text = given as string;
  if (file !== undefined) {
    try {
      text = await readFile(resolve(context.cwd, file), "utf8");
    } catch (error) {
      throw new CliError(`can't read ${file}: ${error instanceof Error ? error.message : error}`);
    }
  }
  if (text.trim() === "") throw new UsageError(`the reply is empty\n\n${CHAT_USAGE}`);
  const client = await EngineClient.connect(context);
  const answer = await client.post<{ message: ChatMessage }>(`${path(id)}/replies`, { text });
  print(context, answer, [`Replied (message ${answer.message.seq})`]);
  return 0;
}

// ── In a terminal ─────────────────────────────────────────────────────────────

async function chatTalk(argv: readonly string[], context: CliContext): Promise<number> {
  const args = parseArgs(argv, { new: "boolean", chat: "string" });
  const [project] = positionals(args, ["the project"], CHAT_USAGE);
  const id = args.strings.get("chat");
  if (id !== undefined && args.booleans.has("new")) {
    throw new UsageError("give --new or --chat, not both");
  }
  const client = await EngineClient.connect(context);
  // The feed from before the messages are read, so none is missed.
  const { cursor } = await client.get<FeedBatch>("/v1/events");
  const chat = await chosenChat(client, project as string, id, args.booleans.has("new"));
  return new Talk(client, context, chat, cursor).run();
}

/** The chat to go on in: the one named, the open one, or a new one. */
async function chosenChat(
  client: EngineClient,
  project: string,
  id: string | undefined,
  fresh: boolean,
): Promise<ChatView> {
  const { chats } = await client.get<{ chats: ChatView[] }>(listPath(project));
  if (id !== undefined) {
    const named = chats.find((c) => c.id === id);
    if (named === undefined) throw new CliError(`${project} has no chat ${id}`);
    if (named.open) return named;
    return start(client, `${path(id)}/reopen`);
  }
  const open = chats.find((c) => c.open);
  if (open !== undefined && fresh) {
    throw new CliError(
      `${project} has an open chat, ${open.id}: go on in it (board chat ${project}), or end it first (board chat end ${open.id})`,
    );
  }
  if (open !== undefined) return open;
  return start(client, listPath(project));
}

/** Opens or reopens a chat; a refusal for the node's open chats says how to end each (§9.3). */
async function start(client: EngineClient, at: string): Promise<ChatView> {
  try {
    // It answers once the chat's agent runs, which may take a clone first.
    return (await client.post<{ chat: ChatView }>(at, {}, { slow: true })).chat;
  } catch (error) {
    if (!(error instanceof CliError) || error.body?.error.code !== "at_capacity") throw error;
    const chats = error.body.error.details?.chats as OpenChat[] | undefined;
    if (chats === undefined) throw error;
    const ends = chats.map(
      (c) => `  board chat end ${c.id}   # ${plain(c.title)}, in ${c.project}`,
    );
    throw new CliError([plain(error.message), ...ends].join("\n"), error.exitCode, error.body);
  }
}

interface FeedBatch {
  cursor: string;
  changes: { kind: string; id?: string }[];
  reset: boolean;
}

/** One `board chat <project>`: prints what comes and sends what is typed, until either ends it. */
class Talk {
  private seq = 0;
  /** Messages typed here, which the terminal shows already. */
  private readonly own = new Set<number>();
  private agent: ChatView["agent"] | undefined;
  /** Sending and reading take turns, so a message typed here isn't printed again. */
  private turn: Promise<unknown> = Promise.resolve();
  private readonly input: ChatInput;

  constructor(
    private readonly client: EngineClient,
    private readonly context: CliContext,
    private chat: ChatView,
    private cursor: string | undefined,
  ) {
    this.input = context.chatInput?.() ?? terminalInput(!context.json);
  }

  async run(): Promise<number> {
    const { context } = this;
    if (!context.json) context.out(`Chat ${this.chat.id}: ${plain(this.chat.title)}`);
    try {
      const code = await this.inTurn(() => this.read());
      if (code !== undefined) return code;
      return await new Promise<number>((resolve, reject) => {
        this.follow().then(resolve, reject);
        this.type().then(resolve, reject);
      });
    } finally {
      this.input.close();
    }
  }

  /** Sends what is typed; resolves with the exit code when the person leaves or ends the chat. */
  private async type(): Promise<number> {
    const { context, client, chat } = this;
    let message = "";
    /** Whether it was done; a refusal (too long, the chat just ended) is said, and the talk goes on. */
    const attempt = async (work: () => Promise<void>): Promise<boolean> => {
      try {
        await this.inTurn(work);
        return true;
      } catch (error) {
        if (!(error instanceof CliError)) throw error;
        this.show(() => context.err(`board: ${error.message}`));
        return false;
      }
    };
    const send = async () => {
      const text = message;
      message = "";
      if (text.trim() === "") return;
      await attempt(async () => {
        const answer = await client.post<{ message: ChatMessage }>(`${path(chat.id)}/messages`, {
          text,
        });
        this.own.add(answer.message.seq);
      });
    };
    for await (const line of this.input.lines()) {
      if (line.endsWith("\\")) {
        message += `${line.slice(0, -1)}\n`;
        continue;
      }
      if (message === "" && line.trim() === "/end") {
        const ended = await attempt(async () => {
          await client.post(`${path(chat.id)}/end`);
        });
        if (!ended) continue;
        // Reading prints the note that it ended, and gives the exit code.
        return (await this.inTurn(() => this.read())) ?? 0;
      }
      message += line;
      await send();
    }
    await send();
    if (!context.json) {
      this.show(() => context.out(`Left chat ${chat.id}; it stays open until it is idle for long`));
    }
    return 0;
  }

  /** Prints what comes, from the change feed; resolves with the exit code once the chat ended. */
  private async follow(): Promise<number> {
    let lost = false;
    for (;;) {
      try {
        const since = this.cursor === undefined ? "" : `?since=${encodeURIComponent(this.cursor)}`;
        const batch = await this.client.get<FeedBatch>(`/v1/events${since}`);
        const mine = batch.changes.some((c) => c.kind === "chat" && c.id === this.chat.id);
        if (lost || batch.reset || mine || this.cursor === undefined) {
          const code = await this.inTurn(() => this.read());
          if (code !== undefined) return code;
        }
        this.cursor = batch.cursor;
        lost = false;
      } catch (error) {
        // An answer of the engine's is final; without one it may come back.
        if (!(error instanceof CliError) || error.body !== undefined) throw error;
        if (!lost) {
          this.show(() => this.context.err(`board: ${error.message.split("\n")[0]}; trying again`));
        }
        lost = true;
        await Bun.sleep(this.context.updatingPollMs ?? 2_000);
      }
    }
  }

  /** Prints the messages since the last look; the exit code once the chat isn't open. */
  private async read(): Promise<number | undefined> {
    const { context } = this;
    const detail = await this.client.get<ChatDetail>(`${path(this.chat.id)}?after=${this.seq}`);
    this.chat = detail.chat;
    for (const message of detail.messages) {
      this.seq = Math.max(this.seq, message.seq);
      if (context.json) this.show(() => context.out(JSON.stringify(message)));
      else if (!this.own.delete(message.seq)) {
        this.show(() => context.out(messageText(message)));
      }
    }
    const { agent, open } = detail.chat;
    if (!context.json && open && agent !== this.agent && agent === "working") {
      this.show(() => context.out("… working"));
    }
    this.agent = agent;
    if (open) return undefined;
    return detail.chat.runs.at(-1)?.state === "failed" ? 1 : 0;
  }

  private show(write: () => void): void {
    this.input.show(write);
  }

  private inTurn<T>(work: () => Promise<T>): Promise<T> {
    const result = this.turn.catch(() => {}).then(work);
    this.turn = result.catch(() => {});
    return result;
  }
}

const NAMES = { person: "you", agent: "chat", engine: "board" } as const;

function messageText(message: ChatMessage): string {
  const name = NAMES[message.from];
  const waits = message.queued ? " (waits)" : "";
  const [first = "", ...more] = plain(message.text).trimEnd().split("\n");
  return [`${name}${waits}: ${first}`, ...more.map((l) => (l === "" ? "" : `  ${l}`))].join("\n");
}

/** Text of an agent's for the terminal: without the control characters it would act on. */
function plain(text: string): string {
  return (
    text
      .replace(/\r\n?/g, "\n")
      // biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is taken out
      .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
  );
}

/** Lines typed on this terminal, with a prompt that what is printed meanwhile leaves in place. */
function terminalInput(prompts: boolean): ChatInput {
  const { stdin, stdout } = process;
  const tty = Boolean(stdin.isTTY && stdout.isTTY) && prompts;
  const rl = createInterface({ input: stdin, output: stdout, terminal: tty, prompt: "> " });
  // Kept from the start: lines may come before anyone reads them.
  const typed: string[] = [];
  let closed = false;
  let wake = () => {};
  rl.on("line", (line) => {
    typed.push(line);
    wake();
  });
  rl.on("close", () => {
    closed = true;
    wake();
  });
  if (tty) rl.on("SIGINT", () => rl.close());
  return {
    async *lines() {
      for (;;) {
        const line = typed.shift();
        if (line !== undefined) yield line;
        else if (closed) return;
        else {
          if (tty) rl.prompt();
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      }
    },
    show(write) {
      if (tty) {
        cursorTo(stdout, 0);
        clearLine(stdout, 0);
      }
      write();
      if (tty && !closed) rl.prompt(true);
    },
    close: () => rl.close(),
  };
}
