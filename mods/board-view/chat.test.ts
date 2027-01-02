import { beforeEach, describe, expect, test } from "bun:test";
import type { ChatDetail, ChatMessage, ChatView } from "@herdr-board/core/chat-views";
import {
  argsOf,
  click,
  commands,
  descendants,
  draw,
  type FakeElement,
  having,
  installFakeApp,
  LiveCx,
  overlays,
  textIn,
  textOf,
  typeInto,
} from "../fake-app.js";
import { FakeEngine, openView, refusal } from "../fake-engine.js";
import { chatFromProps, viewFromProps } from "./board.js";
import { board } from "./drawings.test-helpers.js";

installFakeApp();

const LIST = "/v1/projects/dash/chats";
const A = "c_00000000000a";
const B = "c_00000000000b";
const C = "c_00000000000c";
const AT = "2026-12-01T08:00:00Z";
const INPUT = "Write a message (⌘Enter sends it)";

function chat(id: string, more: Partial<ChatView> = {}): ChatView {
  const open = more.open ?? false;
  const run = {
    id: `r_${id}`,
    state: open ? "working" : "stopped",
    node: "self",
    terminal: "t1",
    started_at: AT,
    ended_at: open ? null : AT,
    ...(open ? {} : { ended: "person" }),
  } as ChatView["runs"][number];
  return {
    id,
    title: `Title ${id.at(-1)}`,
    project: "dash",
    created: AT,
    updated: AT,
    open,
    agent: open ? "resting" : null,
    runs: [run],
    last_seq: 0,
    queued: [],
    ...more,
  };
}

function message(seq: number, from: ChatMessage["from"], text: string, more = {}): ChatMessage {
  return { seq, at: AT, from, text, run: `r_${A}`, ...more };
}

/** An engine that keeps chats, and answers `?after=` as the real one. */
class ChatEngine extends FakeEngine {
  chats: ChatView[] = [];
  messages: Record<string, ChatMessage[]> = {};
  reads: string[] = [];
  /** Holds back the answers to reads of a path until they are let go. */
  held = new Map<string, Promise<void>>();

  override async get(path: string): Promise<unknown> {
    this.reads.push(path);
    const [base = "", query] = path.split("?after=");
    if (base === LIST) return { chats: this.chats };
    const id = base.startsWith("/v1/chats/") ? base.slice("/v1/chats/".length) : null;
    if (id === null) return super.get(path);
    const found = this.chats.find((c) => c.id === id);
    if (found === undefined) throw refusal("not_found", `unknown chat: ${id}`);
    const messages = (this.messages[id] ?? []).filter((m) => m.seq > Number(query ?? 0));
    const last_seq = this.messages[id]?.at(-1)?.seq ?? 0;
    const answer: ChatDetail = { chat: { ...found, last_seq }, messages };
    await this.held.get(path);
    return answer;
  }

  hold(path: string): () => void {
    let go = () => {};
    this.held.set(path, new Promise((resolve) => (go = resolve)));
    return go;
  }
}

let engine: ChatEngine;
let cx: LiveCx;

beforeEach(() => {
  engine = new ChatEngine({
    "/v1/projects": { projects: [{ slug: "dash", name: "Dash" }] },
    "/v1/projects/dash/board": board(),
  });
  engine.chats = [chat(B), chat(A, { open: true })];
  engine.messages = {
    [A]: [message(1, "person", "What is stuck?"), message(2, "agent", "**DASH-4**")],
    [B]: [message(1, "person", "From before")],
  };
  cx = new LiveCx();
  commands.length = 0;
  overlays.length = 0;
});

type View = Awaited<ReturnType<typeof openView>>;

async function open(props: Record<string, unknown> = { project: "dash", view: "chat" }) {
  const view = await openView("board-view", props, engine);
  await view.chat.sync(cx);
  await cx.settle();
  return view;
}

/** A change of the feed: the client reads the list again and tells the view. */
async function change(view: View) {
  await view.chat.list.reload();
  await view.chat.sync(cx);
  await cx.settle();
}

/** The same while a request is under way, which `settle` would wait for. */
async function changeMeanwhile(view: View) {
  await view.chat.list.reload();
  await view.chat.sync(cx);
}

const text = (view: View) => textOf(draw(view));
const drawn = (view: View, id: string) => having(draw(view), "id", id).length > 0;
const press = (view: View, key: string, modifiers = {}) => {
  const [root] = having(draw(view), "id", "chat");
  const handler = root && argsOf(root, "on_key_down")?.[0];
  (handler as (e: unknown, cx: LiveCx) => void)({ key, modifiers }, cx);
};

/** Esc in the message field (`Textarea`) or the title's (`Input`). */
function escapeIn(view: View, kind: "Textarea" | "Input") {
  const field = descendants(draw(view)).find((el) => el.nested.some((n) => n.kind === kind));
  const handler = field && argsOf(field, "on_key_down")?.[0];
  (handler as (e: unknown, cx: LiveCx) => void)({ key: "escape", modifiers: {} }, cx);
}

test("the props ask for the project's chat, or for one", () => {
  expect(viewFromProps({ project: "dash", view: "chat" })).toBe("chat");
  expect(viewFromProps({ chat: A })).toBe("chat");
  expect(chatFromProps({ chat: A })).toBe(A);
  expect(chatFromProps({ chat: 3 })).toBeNull();
});

test("the board's toolbar opens it as a tab", async () => {
  const view = await openView("board-view", { project: "dash" }, engine);
  click(draw(view), "open-chat", cx);
  expect(commands).toEqual([
    {
      name: "tab.new",
      args: {
        name: "Chat · dash",
        mod: "board-view",
        props: { project: "dash", view: "chat" },
      },
    },
  ]);
});

describe("what it shows", () => {
  test("the open chat before the newest, its messages and what it does; the list beside it", async () => {
    const view = await open();
    const said = text(view);
    for (const part of ["What is stuck?", "**DASH-4**", "The agent waits for you.", "Title b"]) {
      expect(said).toContain(part);
    }
    expect(said).not.toContain("From before");
    click(draw(view), `chat-line-${B}`, cx);
    await cx.settle();
    expect(text(view)).toContain("From before");
    expect(drawn(view, "chat-send")).toBe(false);
    expect(drawn(view, "chat-reopen")).toBe(true);
  });

  test("one chat asked for, with its project or without", async () => {
    for (const props of [{ project: "dash", view: "chat", chat: B }, { chat: B }]) {
      expect(text(await open(props))).toContain("From before");
    }
  });

  test("a chat asked for that is gone says so", async () => {
    expect(text(await open({ project: "dash", chat: C }))).toContain("This chat is gone.");
    expect(text(await open({ chat: C }))).toContain(`unknown chat: ${C}`);
  });

  test("a project without chats offers one; the palette's picks a project first", async () => {
    engine.chats = [];
    const view = await open({ view: "chat" });
    click(draw(view), "pick-dash", cx);
    await cx.settle();
    expect(text(view)).toContain("No chats yet.");
    expect(drawn(view, "chat-new")).toBe(true);
  });

  test("a change reads only the messages it doesn't have", async () => {
    engine.chats = [chat(A, { open: true, queued: [3] })];
    engine.messages[A]?.push(message(3, "person", "And then?", { queued: true }));
    const view = await open();
    expect(drawn(view, "chat-waits-3")).toBe(true);
    engine.reads = [];
    engine.messages[A]?.push(message(4, "agent", "Nothing more."));
    engine.chats = [chat(A, { open: true })];
    await change(view);
    expect(engine.reads).toEqual([LIST, `/v1/chats/${A}?after=3`]);
    expect(text(view)).toContain("Nothing more.");
    expect(drawn(view, "chat-waits-3")).toBe(false);
  });

  test("it stays on its chat when that ends and another opens", async () => {
    const view = await open();
    engine.chats = [chat(C, { open: true }), chat(B), chat(A)];
    await change(view);
    expect(text(view)).toContain("What is stuck?");
    expect(text(view)).toContain("You ended this chat.");
  });

  test("a draft's note opens the draft; a blocked agent's goes to it, or says why not", async () => {
    engine.chats = [chat(A, { open: true, agent: "blocked" })];
    engine.messages[A] = [
      message(1, "engine", "Proposed", { about: { kind: "draft", draft: "2026-12-01-chat-x" } }),
      message(2, "engine", "Maybe lost", { about: { kind: "unconfirmed" } }),
    ];
    const view = await open();
    click(draw(view), "chat-link-1", cx);
    expect(overlays.map((o) => [o.mod, o.props])).toEqual([
      ["board-ticket", { draft: "2026-12-01-chat-x" }],
    ]);
    expect(text(view)).toContain("The agent asks something in its terminal.");
    click(draw(view), "chat-link-2", cx);
    expect(text(view)).toContain("This app doesn't show the run's terminal");
  });

  test("an invalid file: what is wrong, and only End chat", async () => {
    engine.chats = [chat(A, { open: true, problem: "title must not be blank" })];
    const view = await open();
    expect(engine.reads).not.toContain(`/v1/chats/${A}`);
    expect(text(view)).toContain("title must not be blank");
    const actions = ["chat-send", "chat-rename", "chat-delete", "chat-end"];
    expect(actions.filter((id) => drawn(view, id))).toEqual(["chat-end"]);
  });

  test("messages that can't be read say why, and come with the next change", async () => {
    const view = await open();
    view.client.get = async (path: string) => {
      if (path !== LIST) throw refusal("unreachable", "can't reach the engine");
      return engine.get(path);
    };
    await change(view);
    expect(text(view)).toContain("Its messages can't be read: can't reach the engine");
    expect(text(view)).toContain("What is stuck?");
    view.client.get = (path: string) => engine.get(path);
    await change(view);
    expect(text(view)).not.toContain("can't be read");
  });
});

describe("a very long chat", () => {
  const COUNT = 1_000;
  /** The first and the last message drawn, and how many. */
  const shown = (view: View) => {
    const seqs = descendants(draw(view)).flatMap((el) => {
      const id = /^chat-message-(\d+)$/.exec(String(argsOf(el, "id")?.[0]));
      return id === null ? [] : [Number(id[1])];
    });
    return [seqs[0], seqs.at(-1), seqs.length];
  };
  /** `target`: the id of what the view last scrolled to. */
  async function openLong() {
    engine.messages[A] = Array.from({ length: COUNT }, (_, i) => message(i + 1, "agent", "Said"));
    const view = await open();
    const scrolled: number[] = [];
    view.chat.scroll.scroll_to_item = (i: number) => scrolled.push(i);
    const target = () => {
      const [list] = having(draw(view), "id", `chat-messages-${A}`);
      return argsOf(list?.nested[scrolled.at(-1) ?? -1] as FakeElement, "id")?.[0];
    };
    return { view, target };
  }

  test("draws its latest messages; Show earlier and Show later go through the others", async () => {
    const { view, target } = await openLong();
    expect(shown(view)).toEqual([701, 1_000, 300]);
    expect(drawn(view, "chat-later")).toBe(false);
    click(draw(view), "chat-earlier", cx);
    expect(shown(view)).toEqual([501, 800, 300]);
    // What was at the top is still in view.
    expect(target()).toBe("chat-message-701");
    for (let i = 0; i < 3; i++) click(draw(view), "chat-earlier", cx);
    expect(shown(view)).toEqual([1, 300, 300]);
    expect(target()).toBe("chat-message-101");
    expect(drawn(view, "chat-earlier")).toBe(false);
    click(draw(view), "chat-later", cx);
    expect(shown(view)).toEqual([201, 500, 300]);
    expect(target()).toBe("chat-message-300");
    for (let i = 0; i < 3; i++) click(draw(view), "chat-later", cx);
    expect(shown(view)).toEqual([701, 1_000, 300]);
    expect(drawn(view, "chat-later")).toBe(false);
  });

  test("a new message leaves the earlier ones in view; sending goes to the latest", async () => {
    const { view } = await openLong();
    click(draw(view), "chat-earlier", cx);
    engine.messages[A]?.push(message(COUNT + 1, "agent", "New"));
    await change(view);
    expect(shown(view)).toEqual([501, 800, 300]);
    typeInto(INPUT, "Why?", cx);
    engine.onWrite = () => {
      engine.messages[A]?.push(message(COUNT + 2, "person", "Why?"));
      return {};
    };
    click(draw(view), "chat-send", cx);
    await cx.settle();
    expect(shown(view)).toEqual([703, 1_002, 300]);
  });
});

describe("a read that fails", () => {
  /** Reads of messages fail while `down`; each waits for `go`. */
  function failing(view: View) {
    const state = { down: true, go: () => {} };
    const wait = new Promise<void>((resolve) => (state.go = resolve));
    view.client.get = async (path: string) => {
      if (path === LIST || !state.down) return engine.get(path);
      await wait;
      // Only the first one.
      state.down = false;
      throw refusal("unreachable", "can't reach the engine");
    };
    return state;
  }

  test("is followed by the one asked for meanwhile", async () => {
    const view = await open();
    const state = failing(view);
    const first = view.chat.read();
    engine.messages[A]?.push(message(3, "agent", "Came meanwhile"));
    await view.chat.read();
    state.go();
    await first;
    expect(text(view)).toContain("Came meanwhile");
    expect(text(view)).not.toContain("can't be read");
  });

  test("is tried again after a while, and only then", async () => {
    const view = await open();
    const state = failing(view);
    state.go();
    await change(view);
    expect(text(view)).toContain("Its messages can't be read");
    view.chat.retry(cx);
    await cx.settle();
    expect(text(view)).not.toContain("can't be read");
    engine.reads = [];
    view.chat.retry(cx);
    await cx.settle();
    expect(engine.reads).toEqual([]);
  });
});

describe("answers that arrive late", () => {
  test("a read for the chat shown before doesn't land in this one", async () => {
    const view = await open();
    engine.messages[A]?.push(message(3, "agent", "Late for A"));
    const go = engine.hold(`/v1/chats/${A}?after=2`);
    await view.chat.list.reload();
    const reading = view.chat.sync(cx);
    click(draw(view), `chat-line-${B}`, cx);
    await cx.settle();
    go();
    await reading;
    expect(text(view)).toContain("From before");
    expect(text(view)).not.toContain("Late for A");
    // And A has it once shown again.
    click(draw(view), `chat-line-${A}`, cx);
    await cx.settle();
    expect(text(view)).toContain("Late for A");
  });

  test("neither does one for another project's chat", async () => {
    const view = await open();
    const go = engine.hold(`/v1/chats/${A}?after=2`);
    engine.messages[A]?.push(message(3, "agent", "Late for dash"));
    await view.chat.list.reload();
    const reading = view.chat.sync(cx);
    engine.answers["/v1/projects/other/chats"] = { chats: [] };
    view.switchTo("other", cx);
    await cx.settle();
    go();
    await reading;
    expect(text(view)).toContain("No chats yet.");
    expect(text(view)).not.toContain("Late for dash");
  });

  test("a sent message is for its chat, and what is typed in another stays there", async () => {
    const view = await open();
    typeInto(INPUT, "For A", cx);
    let go = () => {};
    const waits = new Promise<void>((resolve) => (go = resolve));
    engine.onWrite = async () => {
      await waits;
      throw refusal("chat_ended", "ended");
    };
    click(draw(view), "chat-send", cx);
    click(draw(view), `chat-line-${B}`, cx);
    expect(textIn(INPUT)).toBe("");
    go();
    await cx.settle();
    expect(engine.sent).toEqual([
      { method: "POST", path: `/v1/chats/${A}/messages`, body: { text: "For A" } },
    ]);
    // Its refusal and its text are A's.
    expect(text(view)).not.toContain("Not sent");
    expect(textIn(INPUT)).toBe("");
    click(draw(view), `chat-line-${A}`, cx);
    await cx.settle();
    expect(text(view)).toContain("Not sent: the chat has ended.");
    expect(textIn(INPUT)).toBe("For A");
  });

  test("a chat that opens after the person went elsewhere doesn't pull them back", async () => {
    engine.chats = [chat(B), chat(A)];
    const view = await open();
    let go = () => {};
    const waits = new Promise<void>((resolve) => (go = resolve));
    engine.onWrite = async () => {
      await waits;
      engine.chats = [chat(C, { open: true }), ...engine.chats];
      return { chat: engine.chats[0] };
    };
    click(draw(view), "chat-new", cx);
    expect(text(view)).toContain("Starting a chat…");
    click(draw(view), `chat-line-${A}`, cx);
    go();
    await cx.settle();
    expect(text(view)).toContain("What is stuck?");
    expect(drawn(view, `chat-line-${C}`)).toBe(true);
  });

  /**
   * New chat pressed in the ended B, with A beside it. `listed`: a change that
   * brings the new chat C; `answer`: the engine's, a refusal when it is one.
   */
  async function starting() {
    engine.chats = [chat(B), chat(A)];
    const view = await open();
    let go = () => {};
    const waits = new Promise<void>((resolve) => (go = resolve));
    let refused: Error | null = null;
    engine.onWrite = async () => {
      await waits;
      if (refused !== null) throw refused;
      return { chat: chat(C, { open: true }) };
    };
    click(draw(view), "chat-new", cx);
    return {
      view,
      goTo: (id: string) => click(draw(view), `chat-line-${id}`, cx),
      listed: async () => {
        engine.chats = [chat(C, { open: true, step: "clone" }), chat(B), chat(A)];
        await changeMeanwhile(view);
      },
      answer: async (error: Error | null = null) => {
        refused = error;
        go();
        await cx.settle();
      },
      shown: () => view.chat.place().chat,
    };
  }

  test("a chat that starts is gone to once: back at the old one, the person stays there", async () => {
    const { goTo, listed, answer, shown } = await starting();
    await listed();
    expect(shown()).toBe(C);
    goTo(B);
    await listed();
    expect(shown()).toBe(B);
    await answer();
    expect(shown()).toBe(B);
  });

  test("whoever went elsewhere and came back isn't moved, by the list or by the answer", async () => {
    for (const early of [true, false]) {
      const { goTo, listed, answer, shown } = await starting();
      goTo(A);
      goTo(B);
      if (early) await listed();
      expect(shown()).toBe(B);
      engine.chats = [chat(C, { open: true }), chat(B), chat(A)];
      await answer();
      expect(shown()).toBe(B);
    }
  });

  test("neither is who went to another project and came back", async () => {
    const { view, listed, answer, shown } = await starting();
    view.chat.moveTo("other", cx);
    view.chat.moveTo("dash", cx, B);
    await listed();
    expect(shown()).toBe(B);
    await answer();
    expect(shown()).toBe(B);
  });

  test("nor who did so while the open chat was still being ended for the new one", async () => {
    engine.chats = [chat(B), chat(A, { open: true })];
    const view = await open();
    let go = () => {};
    const ends = new Promise<void>((resolve) => (go = resolve));
    engine.onWrite = async (sent) => {
      if (sent.path.endsWith("/end")) {
        await ends;
        return {};
      }
      engine.chats = [chat(C, { open: true }), chat(B), chat(A)];
      return { chat: engine.chats[0] };
    };
    click(draw(view), "chat-new", cx);
    click(draw(view), "chat-confirm", cx);
    click(draw(view), `chat-line-${B}`, cx);
    click(draw(view), `chat-line-${A}`, cx);
    go();
    await cx.settle();
    expect(engine.sent).toHaveLength(2);
    expect(view.chat.place().chat).toBe(A);
  });

  test("a refused New chat doesn't go to a chat that opens after it", async () => {
    const { view, listed, answer, shown } = await starting();
    engine.chats = [chat(C, { open: true }), chat(B), chat(A)];
    await answer(refusal("chat_open", "open"));
    expect(shown()).toBe(B);
    expect(text(view)).toContain("the project has an open chat already");
    await listed();
    expect(shown()).toBe(B);
  });
});

describe("the person's actions", () => {
  test("Send and ⌘Enter send; what was typed meanwhile stays", async () => {
    const view = await open();
    expect(() => click(draw(view), "chat-send", cx)).toThrow("nothing to click");
    typeInto(INPUT, "Why?", cx);
    engine.onWrite = () => {
      engine.messages[A]?.push(message(3, "person", "Why?"));
      typeInto(INPUT, "Why? And", cx);
      return {};
    };
    press(view, "enter", { platform: true });
    await cx.settle();
    expect(engine.sent).toHaveLength(1);
    expect(text(view)).toContain("Why?");
    expect(textIn(INPUT)).toBe(" And");
  });

  test("a message that is too long can't be sent, and says so", async () => {
    const view = await open();
    typeInto(INPUT, "x".repeat(8_001), cx);
    expect(text(view)).toContain("A message holds at most 8,000 characters");
    press(view, "enter", { control: true });
    expect(engine.sent).toEqual([]);
  });

  test("New chat opens one and goes to it", async () => {
    engine.chats = [chat(B)];
    const view = await open();
    engine.onWrite = () => {
      engine.chats = [chat(C, { open: true }), chat(B)];
      return { chat: engine.chats[0] };
    };
    click(draw(view), "chat-new", cx);
    await cx.settle();
    expect(engine.sent).toEqual([{ method: "POST", path: LIST, body: {} }]);
    expect(view.chat.place()).toEqual({ project: "dash", chat: C });
    expect(drawn(view, "chat-send")).toBe(true);
  });

  test("a refused New chat says why", async () => {
    engine.chats = [];
    const view = await open();
    engine.onWrite = () => {
      throw refusal("at_capacity", "dash has 2 of 2 agents");
    };
    click(draw(view), "chat-new", cx);
    await cx.settle();
    expect(text(view)).toContain("Couldn't open a chat: dash has 2 of 2 agents.");
  });

  test("the first message opens the chat with it; a refusal stands by it and keeps it", async () => {
    engine.chats = [];
    const view = await open();
    expect(() => click(draw(view), "chat-send", cx)).toThrow("nothing to click");
    typeInto(INPUT, "What is going on?", cx);
    const chats = [
      { id: B, title: "Plans", project: "other" },
      { id: A, title: "Ideas", project: "third" },
    ];
    engine.onWrite = (sent) => {
      if (sent.path.endsWith("/end")) return {};
      if (engine.sent.length === 1) {
        throw refusal("at_capacity", "full", { node: "gpu-box", chats });
      }
      engine.chats = [chat(C, { open: true })];
      engine.messages[C] = [message(1, "person", "What is going on?", { queued: true })];
      return { chat: engine.chats[0] };
    };
    click(draw(view), "chat-send", cx);
    await cx.settle();
    expect(text(view)).toContain(
      "Couldn't open a chat: gpu-box has as many open chats as it may: “Plans” in other, “Ideas” in third.",
    );
    expect(text(view)).toContain("End “Plans” (other)");
    expect(textIn(INPUT)).toBe("What is going on?");
    // Keeping them leaves the reason and the message.
    press(view, "escape");
    expect(drawn(view, "chat-confirm")).toBe(false);
    expect(text(view)).toContain("as many open chats");

    engine.sent = [];
    click(draw(view), "chat-send", cx);
    await cx.settle();
    click(draw(view), "chat-confirm-2", cx);
    await cx.settle();
    const first = { method: "POST", path: LIST, body: { message: "What is going on?" } };
    expect(engine.sent).toEqual([
      first,
      { method: "POST", path: `/v1/chats/${A}/end`, body: undefined },
      first,
    ]);
    expect(view.chat.place().chat).toBe(C);
    expect(textIn(INPUT)).toBe("");
  });

  test("a chat that starts is shown at once, with what its start waits for", async () => {
    engine.chats = [chat(B)];
    const view = await open();
    let go = () => {};
    const waits = new Promise<void>((resolve) => (go = resolve));
    engine.onWrite = async () => {
      await waits;
      return { chat: engine.chats[0] };
    };
    click(draw(view), "chat-new", cx);
    const starts = { open: true, agent: "working" } as const;
    engine.chats = [chat(C, { ...starts, step: "clone" }), chat(B)];
    await changeMeanwhile(view);
    expect(view.chat.place().chat).toBe(C);
    expect(text(view)).toContain("Cloning the project on self…");
    typeInto(INPUT, "And then?", cx);
    engine.chats = [chat(C, { ...starts, step: "agent" }), chat(B)];
    await changeMeanwhile(view);
    expect(text(view)).toContain("Starting the agent on self…");
    engine.chats = [chat(C, { ...starts, agent: "blocked", step: "agent" }), chat(B)];
    await changeMeanwhile(view);
    expect(text(view)).toContain("The agent asks something in its terminal.");
    // The start fails: why, and what was typed is still there.
    const run = { ...chat(C).runs[0], state: "failed", error: "no such repository" };
    engine.chats = [chat(C, { runs: [run as ChatView["runs"][number]] }), chat(B)];
    go();
    await cx.settle();
    expect(text(view)).toContain("The agent failed: no such repository.");
    expect(text(view)).toContain("What you typed isn't lost");
    engine.chats = [chat(C, { open: true }), chat(B)];
    await change(view);
    expect(textIn(INPUT)).toBe("And then?");
  });

  /** Refuses New chat as the node is full of other projects' chats; an end waits for `answer`. */
  function fullNode() {
    let answer = () => {};
    const waits = new Promise<void>((resolve) => (answer = resolve));
    const chats = [{ id: B, title: "Plans", project: "other" }];
    engine.onWrite = async (sent) => {
      if (!sent.path.endsWith("/end")) {
        throw refusal("at_capacity", "full", { node: "gpu-box", chats });
      }
      await waits;
      throw refusal("node_unavailable", "gpu-box can't be reached");
    };
    return answer;
  }

  test("another project's chat is ended, and can't be: both are said where that was asked", async () => {
    for (const [chats, button] of [
      [[], "chat-send"],
      [[chat(A)], "chat-new"],
      [[chat(A)], "chat-reopen"],
    ] as const) {
      engine.chats = [...chats];
      const answer = fullNode();
      const view = await open();
      if (chats.length === 0) typeInto(INPUT, "What is going on?", cx);
      click(draw(view), button, cx);
      await cx.settle();
      click(draw(view), "chat-confirm", cx);
      expect(text(view)).toContain("Ending the chat…");
      answer();
      await cx.settle();
      expect(text(view)).toContain("Couldn't end “Plans”: gpu-box can't be reached.");
      if (chats.length === 0) expect(textIn(INPUT)).toBe("What is going on?");
    }
  });

  /** An empty project whose first chat is being started with "Hi"; `answer` lets the engine answer. */
  async function startFirst(answers: () => unknown) {
    engine.chats = [];
    const view = await open();
    typeInto(INPUT, "Hi", cx);
    let answer = () => {};
    const waits = new Promise<void>((resolve) => (answer = resolve));
    engine.onWrite = async () => {
      await waits;
      return answers();
    };
    click(draw(view), "chat-send", cx);
    typeInto(INPUT, "Hi and then?", cx);
    return { view, answer };
  }

  test("what is typed after Send goes along to the new chat, shown before the answer or with it", async () => {
    for (const early of [true, false]) {
      const opened = [chat(C, { open: true })];
      const { view, answer } = await startFirst(() => {
        engine.chats = opened;
        return { chat: opened[0] };
      });
      let typed = " and then?";
      if (early) {
        engine.chats = opened;
        await changeMeanwhile(view);
        expect(view.chat.place().chat).toBe(C);
        expect(textIn(INPUT)).toBe(typed);
        typed += " Now?";
        typeInto(INPUT, typed, cx);
      }
      answer();
      await cx.settle();
      expect(view.chat.place().chat).toBe(C);
      expect(textIn(INPUT)).toBe(typed);
      // It is that chat's: Send sends it there.
      engine.sent = [];
      engine.onWrite = () => ({});
      click(draw(view), "chat-send", cx);
      await cx.settle();
      expect(engine.sent).toEqual([
        { method: "POST", path: `/v1/chats/${C}/messages`, body: { text: typed } },
      ]);
    }
  });

  test("a first message refused as another chat opened meanwhile is in that one's field", async () => {
    for (const early of [true, false]) {
      const { view, answer } = await startFirst(() => {
        engine.chats = [chat(C, { open: true })];
        throw refusal("chat_open", "open");
      });
      if (early) {
        engine.chats = [chat(C, { open: true })];
        await changeMeanwhile(view);
      }
      answer();
      await cx.settle();
      expect(text(view)).toContain("the project has an open chat already");
      expect(view.chat.place().chat).toBe(C);
      expect(textIn(INPUT)).toBe("Hi and then?");
    }
  });

  test("with an open chat, New chat and Reopen offer to go to it or end it first", async () => {
    const view = await open({ project: "dash", chat: B });
    click(draw(view), "chat-reopen", cx);
    expect(engine.sent).toEqual([]);
    expect(text(view)).toContain("“Title a” is open");
    click(draw(view), "chat-go", cx);
    await cx.settle();
    expect(view.chat.place().chat).toBe(A);
    // Already there, it only takes the question back.
    click(draw(view), "chat-new", cx);
    click(draw(view), "chat-go", cx);
    expect(drawn(view, "chat-confirm")).toBe(false);

    click(draw(view), `chat-line-${B}`, cx);
    await cx.settle();
    click(draw(view), "chat-reopen", cx);
    engine.onWrite = (sent) => {
      const reopened = sent.path.endsWith("/reopen");
      engine.chats = [chat(B, { open: reopened }), chat(A)];
      return { chat: engine.chats[0] };
    };
    click(draw(view), "chat-confirm", cx);
    await cx.settle();
    expect(engine.sent.map((s) => s.path)).toEqual([`/v1/chats/${A}/end`, `/v1/chats/${B}/reopen`]);
    expect(view.chat.place().chat).toBe(B);
  });

  test("when the open chat can't be ended, the new one isn't opened, and it says why there", async () => {
    const view = await open({ project: "dash", chat: B });
    click(draw(view), "chat-new", cx);
    engine.onWrite = () => {
      throw refusal("node_unavailable", "gpu-box can't be reached");
    };
    click(draw(view), "chat-confirm", cx);
    await cx.settle();
    expect(engine.sent.map((s) => s.path)).toEqual([`/v1/chats/${A}/end`]);
    expect(text(view)).toContain("Couldn't end “Title a”: gpu-box can't be reached.");
  });

  test("when the open chat was ended but the new one is refused, it says both", async () => {
    const view = await open({ project: "dash", chat: B });
    click(draw(view), "chat-new", cx);
    engine.onWrite = (sent) => {
      if (!sent.path.endsWith("/end")) throw refusal("at_capacity", "dash has 2 of 2 agents");
      engine.chats = [chat(A), chat(B)];
      return { chat: engine.chats[0] };
    };
    click(draw(view), "chat-confirm", cx);
    await cx.settle();
    expect(engine.sent.map((s) => s.path)).toEqual([`/v1/chats/${A}/end`, LIST]);
    expect(text(view)).toContain("Ended “Title a”. Couldn't open a chat: dash has 2 of 2 agents.");
  });

  test("End chat and Delete ask; Enter and Esc keep the chat", async () => {
    const view = await open();
    for (const [action, key] of [
      ["chat-end", "enter"],
      ["chat-delete", "escape"],
    ] as const) {
      click(draw(view), action, cx);
      expect(text(view)).toContain("“Title a”");
      press(view, key);
      expect(drawn(view, "chat-confirm")).toBe(false);
    }
    expect(engine.sent).toEqual([]);
  });

  test("a question is taken back with the chat it is about: another shown, or changed", async () => {
    const view = await open();
    click(draw(view), "chat-end", cx);
    click(draw(view), `chat-line-${B}`, cx);
    await cx.settle();
    expect(drawn(view, "chat-confirm")).toBe(false);

    click(draw(view), "chat-delete", cx);
    engine.chats = [chat(B, { open: true }), chat(A)];
    await change(view);
    expect(drawn(view, "chat-confirm")).toBe(false);
    expect(engine.sent).toEqual([]);
  });

  test("a yes does what was asked, also from a drawing that is old by then", async () => {
    const view = await open();
    click(draw(view), "chat-delete", cx);
    const asked = draw(view);
    click(draw(view), `chat-line-${B}`, cx);
    await cx.settle();
    click(asked, "chat-confirm", cx);
    await cx.settle();
    expect(engine.sent.map((s) => [s.method, s.path])).toEqual([["DELETE", `/v1/chats/${A}`]]);
    expect(view.chat.place().chat).toBe(B);
  });

  test("Delete goes back to the project's own chat", async () => {
    const view = await open();
    click(draw(view), "chat-delete", cx);
    engine.onWrite = () => {
      engine.chats = [chat(B)];
      return { id: A, deleted: true };
    };
    click(draw(view), "chat-confirm", cx);
    await cx.settle();
    expect(text(view)).toContain("Deleted “Title a”.");
    expect(text(view)).toContain("From before");
  });

  test("Rename renames the chat it started on; a title that can't be used says why", async () => {
    const view = await open();
    click(draw(view), "chat-rename", cx);
    expect(textIn("The chat's title")).toBe("Title a");
    typeInto("The chat's title", " ", cx);
    expect(text(view)).toContain("A chat needs a title.");
    expect(() => click(draw(view), "chat-rename-save", cx)).toThrow("nothing to click");
    typeInto("The chat's title", "Stuck ones", cx);
    click(draw(view), "chat-rename-save", cx);
    await cx.settle();
    expect(engine.sent).toEqual([
      { method: "PATCH", path: `/v1/chats/${A}`, body: { title: "Stuck ones" } },
    ]);
    expect(drawn(view, "chat-rename-save")).toBe(false);
    // Esc in the message field leaves a rename alone; in the title's it gives it up.
    click(draw(view), "chat-rename", cx);
    escapeIn(view, "Textarea");
    expect(drawn(view, "chat-rename-save")).toBe(true);
    escapeIn(view, "Input");
    expect(drawn(view, "chat-rename-save")).toBe(false);
    // Going to another chat gives a rename up.
    click(draw(view), "chat-rename", cx);
    click(draw(view), `chat-line-${B}`, cx);
    expect(drawn(view, "chat-rename-save")).toBe(false);
  });
});
