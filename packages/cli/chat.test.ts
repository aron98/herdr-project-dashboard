/** `board chat` (§9.3, §13.4) against a stand-in engine; the real one is in test/fake-runtime/chat.e2e.test.ts. */
import { afterEach, describe, expect, test } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ChatMessage, ChatView } from "@herdr-board/core";
import { removeDir, tempDir } from "../engine/store/test-support.test-helpers.ts";
import type { ChatInput } from "./context.ts";
import { main } from "./main.ts";

const ID = "c_0123456789ab";
const AT = "2026-12-01T12:00:00Z";
const VIEW: ChatView = {
  id: ID,
  title: "Plans",
  project: "dash",
  created: AT,
  updated: AT,
  open: true,
  agent: "resting",
  runs: [],
  last_seq: 0,
  queued: [],
};

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await removeDir(dir);
});

const refusal = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status });

/** An engine with one project, whose chats the test sets. */
class StandIn {
  chats: ChatView[] = [];
  messages: ChatMessage[] = [];
  readonly calls: string[] = [];
  readonly out: string[] = [];
  readonly err: string[] = [];
  private cursor = 0;
  private wake = () => {};
  /** Called with each message of the person's. */
  onMessage: (text: string) => void = () => {};
  refuse: Response | undefined;

  /** Something changed: the feed answers. */
  changed(): void {
    this.cursor++;
    this.wake();
  }

  say(from: ChatMessage["from"], text: string): ChatMessage {
    const message = {
      seq: this.messages.length + 1,
      at: AT,
      from,
      text,
      run: "r_1",
      ...(from === "engine" ? { about: { kind: "ended", ended: "person" } } : {}),
    } as ChatMessage;
    this.messages.push(message);
    this.changed();
    return message;
  }

  set(more: Partial<ChatView>): ChatView {
    this.chats = [{ ...(this.chats[0] ?? VIEW), ...more }];
    this.changed();
    return this.chats[0] as ChatView;
  }

  private async answer(method: string, url: URL, body: Record<string, string>): Promise<Response> {
    const { pathname: path, searchParams } = url;
    if (path === "/v1/events") {
      const since = searchParams.get("since");
      if (since !== null && Number(since) === this.cursor) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
      }
      return Response.json({
        cursor: String(this.cursor),
        changes: since === null ? [] : [{ kind: "chat", project: "dash", id: ID }],
        reset: false,
      });
    }
    this.calls.push(`${method} ${path}${method === "GET" ? "" : ` ${JSON.stringify(body)}`}`);
    if (method !== "GET" && this.refuse !== undefined) {
      const { refuse } = this;
      this.refuse = undefined;
      return refuse;
    }
    switch (`${method} ${path}`) {
      case "GET /v1/projects/dash/chats":
        return Response.json({ chats: this.chats });
      case "POST /v1/projects/dash/chats":
      case `POST /v1/chats/${ID}/reopen`:
        return Response.json({ chat: this.set({ open: true }) }, { status: 201 });
      case `GET /v1/chats/${ID}`: {
        const after = Number(searchParams.get("after"));
        return Response.json({
          chat: this.chats[0],
          messages: this.messages.filter((m) => m.seq > after),
        });
      }
      case `POST /v1/chats/${ID}/messages`: {
        const message = this.say("person", body.text as string);
        this.onMessage(body.text as string);
        return Response.json({ message }, { status: 201 });
      }
      case `POST /v1/chats/${ID}/replies`:
        return Response.json({ message: this.say("agent", body.text as string) }, { status: 201 });
      case `POST /v1/chats/${ID}/end`:
        this.say("engine", "The chat was ended.");
        return Response.json({ chat: this.set({ open: false, agent: null }) });
      case `PATCH /v1/chats/${ID}`:
        return Response.json({ chat: this.set({ title: body.title as string }) });
      case `DELETE /v1/chats/${ID}`:
        return Response.json({ id: ID });
    }
    return refusal(404, "not_found", `no ${path}`);
  }

  run(
    argv: string[],
    more: { lines?: () => AsyncIterable<string>; env?: Record<string, string>; cwd?: string } = {},
  ): Promise<number> {
    const input: ChatInput = {
      lines: more.lines ?? async function* () {},
      show: (write) => write(),
      close: () => {},
    };
    return main(argv, {
      env: { BOARD_URL: "http://127.0.0.1:7317", BOARD_TOKEN: "tok", ...more.env },
      home: "/nowhere",
      configDir: "/nowhere/.config/herdr-board",
      cwd: more.cwd ?? "/nowhere",
      fetch: ((url: string, init: RequestInit = {}) =>
        this.answer(
          init.method ?? "GET",
          new URL(url),
          init.body == null ? {} : JSON.parse(init.body as string),
        )) as unknown as typeof fetch,
      updatingPollMs: 1,
      chatInput: () => input,
      out: (text) => this.out.push(text),
      err: (text) => this.err.push(text),
    });
  }
}

/** Until `check` holds. */
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("it didn't happen");
    await Bun.sleep(2);
  }
}

describe("board chat <project>", () => {
  test("opens a chat, sends what is typed and shows the answers; /end ends it", async () => {
    const engine = new StandIn();
    engine.onMessage = (text) => void engine.say("agent", `You said:\n${text}\u001b[2J`);
    const code = await engine.run(["chat", "dash"], {
      async *lines() {
        yield "What is \\";
        yield "next?";
        await until(() => engine.out.length > 1);
        yield " /end ";
      },
    });
    expect(code).toBe(0);
    expect(engine.calls).toContain("POST /v1/projects/dash/chats {}");
    expect(engine.calls).toContain(`POST /v1/chats/${ID}/messages {"text":"What is \\nnext?"}`);
    // What was typed here isn't printed again, and an answer can't drive the terminal.
    expect(engine.out).toEqual([
      `Chat ${ID}: Plans`,
      "chat: You said:\n  What is \n  next?[2J",
      "board: The chat was ended.",
    ]);
  });

  test("goes on in the open chat, showing what was said; ctrl+d leaves it open", async () => {
    const engine = new StandIn();
    engine.set({});
    engine.say("person", "Hi");
    engine.say("agent", "Hello");
    expect(await engine.run(["chat", "dash"])).toBe(0);
    expect(engine.calls.filter((c) => !c.startsWith("GET"))).toEqual([]);
    expect(engine.out).toEqual([
      `Chat ${ID}: Plans`,
      "you: Hi",
      "chat: Hello",
      `Left chat ${ID}; it stays open until it is idle for long`,
    ]);
  });

  test("ends when the chat ends elsewhere; 1 when its run failed", async () => {
    const engine = new StandIn();
    engine.set({});
    const never = async function* () {
      setTimeout(() => {
        engine.say("engine", "The chat's agent failed.");
        engine.set({
          open: false,
          agent: null,
          runs: [{ state: "failed" } as ChatView["runs"][0]],
        });
      }, 5);
      await new Promise(() => {});
      yield "";
    };
    expect(await engine.run(["chat", "dash"], { lines: never })).toBe(1);
    expect(engine.out.at(-1)).toBe("board: The chat's agent failed.");
  });

  test("a node full of open chats: the refusal says how to end each", async () => {
    const engine = new StandIn();
    const chats = [{ id: "c_00000000000b", title: "Plans", project: "other" }];
    const error = { code: "at_capacity", message: "gpu-box is full", details: { chats } };
    engine.refuse = Response.json({ error }, { status: 409 });
    expect(await engine.run(["chat", "dash"], { async *lines() {} })).toBe(1);
    expect(engine.err.join()).toContain("gpu-box is full");
    expect(engine.err.join()).toContain("board chat end c_00000000000b   # Plans, in other");
  });

  test("a refused message is said, and the talk goes on", async () => {
    const engine = new StandIn();
    engine.set({});
    engine.refuse = refusal(400, "message_too_long", "at most 8000 characters");
    const code = await engine.run(["chat", "dash"], {
      async *lines() {
        yield "long";
        yield "short";
      },
    });
    expect(code).toBe(0);
    expect(engine.err.join()).toContain("at most 8000 characters");
    expect(engine.messages.map((m) => m.text)).toEqual(["short"]);
  });

  test("--new is refused while one is open; --chat reopens an ended one", async () => {
    const engine = new StandIn();
    engine.set({});
    expect(await engine.run(["chat", "dash", "--new"])).toBe(1);
    expect(engine.err.join()).toContain(`board chat end ${ID}`);
    engine.set({ open: false });
    expect(await engine.run(["chat", "dash", "--chat", ID])).toBe(0);
    expect(engine.calls).toContain(`POST /v1/chats/${ID}/reopen {}`);
    expect(await engine.run(["chat", "dash", "--chat", "c_ffffffffffff"])).toBe(1);
    expect(await engine.run(["chat", "dash", "--new", "--chat", ID])).toBe(2);
  });

  test("--json prints each message as a line of JSON", async () => {
    const engine = new StandIn();
    engine.set({});
    engine.say("agent", "Hello");
    expect(await engine.run(["--json", "chat", "dash"])).toBe(0);
    expect(engine.out.map((l) => JSON.parse(l))).toEqual(engine.messages);
  });
});

test("list, rename, end and delete", async () => {
  const engine = new StandIn();
  engine.set({});
  expect(await engine.run(["chat", "list", "dash"])).toBe(0);
  expect(engine.out.join("\n")).toMatch(/c_0123456789ab +resting +2026-12-01T12:00:00Z +Plans/);
  expect(await engine.run(["chat", "rename", ID, "Next"])).toBe(0);
  expect(await engine.run(["chat", "end", ID])).toBe(0);
  expect(await engine.run(["chat", "delete", ID])).toBe(0);
  expect(engine.out.slice(-3)).toEqual([
    `Renamed chat ${ID} to Next`,
    `Ended chat ${ID}`,
    `Deleted chat ${ID}`,
  ]);
});

describe("board chat reply", () => {
  const env = { BOARD_CHAT: ID };

  test("answers in the run's chat, with a text or a file", async () => {
    const dir = await tempDir();
    dirs.push(dir);
    await writeFile(join(dir, "answer.md"), "Long\nanswer");
    const engine = new StandIn();
    expect(await engine.run(["chat", "reply", "Yes"], { env })).toBe(0);
    expect(await engine.run(["chat", "reply", "--file", "answer.md"], { env, cwd: dir })).toBe(0);
    expect(engine.messages.map((m) => m.text)).toEqual(["Yes", "Long\nanswer"]);
    expect(engine.out).toEqual(["Replied (message 1)", "Replied (message 2)"]);
  });

  test("needs its chat and a text", async () => {
    const engine = new StandIn();
    expect(await engine.run(["chat", "reply", "Yes"])).toBe(1);
    expect(engine.err.join()).toContain("BOARD_CHAT isn't set");
    expect(await engine.run(["chat", "reply", " "], { env })).toBe(2);
    expect(await engine.run(["chat", "reply", "--file", "nope.md"], { env })).toBe(1);
    expect(engine.calls).toEqual([]);
  });
});
