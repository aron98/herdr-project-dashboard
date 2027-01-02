import { describe, expect, test } from "bun:test";
import { chatNoteText } from "../chats/index.ts";
import type { ChatNote } from "../model/chat.ts";
import {
  alreadyEnded,
  type ChatDetail,
  type ChatMessage,
  type ChatTalk,
  type ChatView,
  carriedOver,
  chatActions,
  chatAgentRun,
  chatDone,
  chatEntries,
  chatFailed,
  chatLine,
  chatStatus,
  deleteQuestion,
  endQuestion,
  fullQuestion,
  goesTo,
  lastSeq,
  leftToSend,
  mergeTalk,
  messageProblem,
  newChatRequest,
  newTalk,
  questionStands,
  renameRequest,
  reopenRequest,
  sendRequest,
  shownChat,
  showsOutcome,
  startedChat,
  startQuestion,
  talkPath,
  titleProblem,
} from "./index.ts";

const NOW = new Date(2026, 11, 1, 12, 0);
const AT = "2026-12-01T10:00:00Z";

type RunView = ChatView["runs"][number];
const run = (over: Partial<RunView> = {}): RunView => ({
  id: "r_1",
  state: "working",
  node: "homelab",
  terminal: "homelab/t1",
  started_at: AT,
  ended_at: null,
  ...over,
});
const chat = (over: Partial<ChatView> = {}): ChatView => ({
  id: "c_1",
  title: "Why is it stuck?",
  project: "dash",
  created: AT,
  updated: AT,
  open: true,
  agent: "resting",
  runs: [run()],
  last_seq: 0,
  queued: [],
  ...over,
});
const ended = (over: Partial<ChatView> = {}, last: Partial<RunView> = {}) =>
  chat({
    open: false,
    agent: null,
    runs: [run({ state: "stopped", ended: "person", ...last })],
    ...over,
  });
const person = (seq: number, queued = false): ChatMessage => ({
  seq,
  at: AT,
  from: "person",
  text: `question ${seq}`,
  run: queued ? null : "r_1",
  ...(queued ? { queued: true as const } : {}),
});
const agent = (seq: number): ChatMessage => ({
  seq,
  at: AT,
  from: "agent",
  text: `answer ${seq}`,
  run: "r_1",
});
const note = (seq: number, about: ChatNote, of = "r_1"): ChatMessage => ({
  seq,
  at: AT,
  from: "engine",
  text: chatNoteText(about),
  run: of,
  about,
});
const answer = (messages: ChatMessage[], over: Partial<ChatView> = {}): ChatDetail => ({
  chat: chat({ last_seq: messages.at(-1)?.seq ?? 0, ...over }),
  messages,
});
const seqs = (talk: ChatTalk) => talk.messages.map((m) => m.seq);
const refused = (code: string, message = "no", details: Record<string, unknown> = {}) => ({
  code,
  message,
  details,
});

describe("the chat shown", () => {
  const old = ended({ id: "c_old" });
  const open = chat({ id: "c_open" });
  const newest = ended({ id: "c_new" });
  test("the one asked for, else the open one, else the newest", () => {
    expect(shownChat([newest, open, old], "c_old")?.id).toBe("c_old");
    expect(shownChat([newest, open, old], null)?.id).toBe("c_open");
    expect(shownChat([newest, old], null)?.id).toBe("c_new");
    expect(shownChat([], null)).toBeUndefined();
  });
  test("one the project doesn't have isn't replaced by another", () => {
    expect(shownChat([newest, open], "c_gone")).toBeUndefined();
  });
});

describe("the messages", () => {
  const read = (messages: ChatMessage[], over: Partial<ChatView> = {}) =>
    mergeTalk(newTalk("dash", "c_1"), answer(messages, over), 0).talk;

  test("asks for all, then for the ones after the last", () => {
    expect(talkPath("c_1", 0)).toBe("/v1/chats/c_1");
    expect(talkPath("c_1", lastSeq(read([person(1), agent(2)])))).toBe("/v1/chats/c_1?after=2");
  });

  test("new ones come after the old, in order and each once", () => {
    const talk = read([person(1), agent(2)]);
    const more = mergeTalk(talk, answer([agent(4), person(3), agent(2)], { last_seq: 4 }), 2);
    expect(more.reread).toBe(false);
    expect(seqs(more.talk)).toEqual([1, 2, 3, 4]);
    // The same answer again changes nothing.
    expect(seqs(mergeTalk(more.talk, answer([person(3), agent(4)]), 2).talk)).toEqual([1, 2, 3, 4]);
  });

  test("an older message's wait follows the chat: delivered, and queued again", () => {
    const talk = read([person(1, true), person(2, true)], { queued: [1, 2] });
    const delivered = mergeTalk(talk, answer([], { last_seq: 2, queued: [2] }), 2).talk;
    expect(chatEntries(delivered.messages, delivered.chat).map((e) => e.waits)).toEqual([
      false,
      true,
    ]);
    const again = mergeTalk(delivered, answer([], { last_seq: 2, queued: [1, 2] }), 2).talk;
    expect(again.messages.map((m) => m.queued)).toEqual([true, true]);
  });

  test("another chat's or project's answer changes nothing", () => {
    const talk = read([person(1)]);
    const others = [{ id: "c_2" }, { project: "other" }];
    for (const other of others) {
      for (const after of [0, 1]) {
        expect(mergeTalk(talk, answer([agent(2)], other), after)).toEqual({ talk, reread: false });
      }
    }
  });

  test("a chat with fewer messages than were read is read anew", () => {
    const talk = read([person(1), agent(2), person(3)]);
    const shorter = mergeTalk(talk, answer([], { last_seq: 1 }), 3);
    expect(shorter).toEqual({ talk, reread: true });
    const anew = mergeTalk(shorter.talk, answer([person(1)]), 0);
    expect(anew.reread).toBe(false);
    expect(seqs(anew.talk)).toEqual([1]);
  });

  test("an answer that leaves a gap is read anew", () => {
    expect(mergeTalk(read([person(1)]), answer([agent(4)]), 3).reread).toBe(true);
  });

  test("sending clears only what was sent", () => {
    expect(leftToSend("Hi", "Hi")).toBe("");
    expect(leftToSend("Hi there", "Hi")).toBe(" there");
    expect(leftToSend("Something else", "Hi")).toBe("Something else");
  });
});

describe("the entries", () => {
  test("who they are from, and only the agent's are markdown", () => {
    const entries = chatEntries([person(1), agent(2), note(3, { kind: "no_reply" })], chat());
    expect(entries.map((e) => [e.name, e.markdown])).toEqual([
      ["You", false],
      ["Agent", true],
      ["Board", false],
    ]);
  });

  test("a draft's note opens the draft, also once the chat has ended", () => {
    const [entry] = chatEntries([note(1, { kind: "draft", draft: "d1" })], ended());
    expect(entry?.link).toEqual({ label: "Open draft", draft: "d1" });
  });

  test("a note about a silent, blocked or unsure agent goes to it while its terminal is there", () => {
    for (const kind of ["no_reply", "unconfirmed", "blocked"] as const) {
      const link = (of: ChatView, by = "r_1") => chatEntries([note(1, { kind }, by)], of)[0]?.link;
      expect(link(chat())).toEqual({ label: "Go to agent", run: "r_1" });
      expect(link(ended())).toBeNull();
      // The chat went on in another run.
      expect(link(chat(), "r_0")).toBeNull();
    }
    const others = [
      note(1, { kind: "ended", ended: "idle" }),
      note(2, { kind: "failed" }),
      note(3, { kind: "handed_off", from: "r_0" }),
      agent(4),
    ];
    expect(chatEntries(others, chat()).every((e) => e.link === null)).toBe(true);
  });
});

describe("the status line", () => {
  const text = (of: ChatView) => chatStatus(of, NOW).text;
  test("says what the agent does", () => {
    expect(text(chat({ agent: "working", runs: [run({ state: "starting" })] }))).toBe(
      "Starting the agent…",
    );
    expect(text(chat({ agent: "working" }))).toBe("The agent is working…");
    expect(text(chat())).toBe("The agent waits for you.");
    expect(chatStatus(chat({ agent: "blocked" }), NOW)).toEqual({
      text: "The agent asks something in its terminal.",
      tone: "blocked",
      agent: "r_1",
    });
  });
  test("says what a start waits for, and a question before that", () => {
    const starts = (step: ChatView["step"]) => chat({ agent: "working", ...(step && { step }) });
    expect((["clone", "checkout", "agent"] as const).map((s) => text(starts(s)))).toEqual([
      "Cloning the project on homelab…",
      "Fetching the project's code on homelab…",
      "Starting the agent on homelab…",
    ]);
    expect(text(chat({ agent: "blocked", step: "agent" }))).toContain("asks something");
  });
  test("says until when it waits for an account", () => {
    const until = new Date(2026, 11, 1, 15, 0).toISOString();
    const waiting = chat({ agent: null, handoff_wait: { until } });
    expect(text(waiting)).toBe("Waiting for an account until 15:00.");
    expect(chatAgentRun(waiting)).toBeNull();
    expect(text(chat({ agent: null, handoff_wait: { until: null } }))).toContain("usage limit");
  });
  test("says how it ended, or why it failed", () => {
    expect(text(ended())).toBe("You ended this chat.");
    expect(text(ended({}, { ended: "idle" }))).toBe("This chat ended: nobody wrote for a while.");
    const failed = ended({}, { state: "failed", error: "no such command" });
    delete failed.runs[0]?.ended;
    expect(text(failed)).toBe("The agent failed: no such command.");
    expect(chatLine(failed).state).toBe("failed");
  });
  test("says what is wrong with an invalid file, and that it can be ended", () => {
    const broken = chat({ problem: "dash/c_1.json: not JSON" });
    expect(text(broken)).toContain("dash/c_1.json: not JSON.");
    expect(text(broken)).toContain("End the chat");
    expect(chatLine(broken).state).toBe("unreadable");
  });
});

describe("the actions", () => {
  test("what a chat offers", () => {
    expect(chatActions(chat())).toEqual(["send", "rename", "end", "delete"]);
    expect(chatActions(ended())).toEqual(["reopen", "rename", "delete"]);
    expect(chatActions(chat({ problem: "x" }))).toEqual(["end"]);
    expect(chatActions(ended({ problem: "x" }))).toEqual([]);
  });

  test("their paths and bodies", () => {
    const sent = (r: { method: string; path: string; body?: unknown }) => [
      r.method,
      r.path,
      r.body,
    ];
    expect(sent(newChatRequest("my proj"))).toEqual(["POST", "/v1/projects/my%20proj/chats", {}]);
    expect(sent(sendRequest(chat(), " Hi\n"))).toEqual([
      "POST",
      "/v1/chats/c_1/messages",
      { text: " Hi\n" },
    ]);
    expect(sent(renameRequest(chat(), " New "))).toEqual([
      "PATCH",
      "/v1/chats/c_1",
      { title: "New" },
    ]);
    expect(sent(reopenRequest(ended()))).toEqual(["POST", "/v1/chats/c_1/reopen", undefined]);
  });

  test("a message or title the engine would refuse is caught before", () => {
    expect(messageProblem("🙂".repeat(8_000))).toBeNull();
    expect(messageProblem("x".repeat(9_000))).toContain("8,000 characters; this one has 1,000");
    expect([titleProblem(" Fine "), titleProblem("🙂".repeat(60))]).toEqual([null, null]);
    for (const bad of [" ", "a\nb", "x".repeat(61)]) expect(titleProblem(bad)).not.toBeNull();
  });
});

describe("the questions", () => {
  const at = { project: "dash", chat: "c_1" };
  const sent = (q: { requests: readonly { method: string; path: string }[] }) =>
    q.requests.map((r) => `${r.method} ${r.path}`);

  test("End chat and Delete name the chat they act on", () => {
    expect(endQuestion(chat()).text).toContain("Why is it stuck?");
    expect(sent(endQuestion(chat()))).toEqual(["POST /v1/chats/c_1/end"]);
    expect(sent(deleteQuestion(ended()))).toEqual(["DELETE /v1/chats/c_1"]);
    expect(deleteQuestion(chat()).text).toContain("its agent is ended first");
    expect(deleteQuestion(ended()).text).not.toContain("agent");
  });

  test("a question stands only while the view shows what it asked about", () => {
    const question = endQuestion(chat());
    const other = chat({ id: "c_2" });
    expect(questionStands(question, [chat()], at)).toBe(true);
    // Another chat, or another project's, is shown.
    expect(questionStands(question, [chat(), other], { ...at, chat: "c_2" })).toBe(false);
    expect(questionStands(question, [chat()], { ...at, project: "other" })).toBe(false);
    // It ended or went meanwhile.
    expect(questionStands(question, [ended()], at)).toBe(false);
    expect(questionStands(question, [], at)).toBe(false);
  });

  test("Delete asked about an ended chat doesn't end one reopened meanwhile", () => {
    const question = deleteQuestion(ended());
    expect(questionStands(question, [ended()], at)).toBe(true);
    expect(questionStands(question, [chat()], at)).toBe(false);
  });

  test("New chat and Reopen offer to go to the open chat or end it first", () => {
    const open = chat({ id: "c_open", title: "Plans" });
    const shown = ended();
    expect(startQuestion(newChatRequest("dash"), [shown], at)).toBeNull();
    const fresh = startQuestion(newChatRequest("dash"), [open, shown], at);
    expect(fresh?.text).toContain("Plans");
    expect(fresh?.go?.chat).toBe("c_open");
    expect(fresh && sent(fresh)).toEqual([
      "POST /v1/chats/c_open/end",
      "POST /v1/projects/dash/chats",
    ]);
    const again = startQuestion(reopenRequest(shown), [open, shown], at);
    expect(again && sent(again)).toEqual([
      "POST /v1/chats/c_open/end",
      "POST /v1/chats/c_1/reopen",
    ]);
    // Another chat is open by then: a yes would end one it didn't name.
    const next = chat({ id: "c_next" });
    expect(fresh && questionStands(fresh, [next, ended({ id: "c_open" }), shown], at)).toBe(false);
    expect(fresh && questionStands(fresh, [open, shown], at)).toBe(true);
  });

  test("a node full of open chats: each is offered to be ended, then the start goes on", () => {
    const chats = [
      { id: "c_a", title: "Plans", project: "web" },
      { id: "c_b", title: "x".repeat(60), project: "api" },
    ];
    const start = newChatRequest("dash", "What is going on?");
    const error = refused("at_capacity", "full", { node: "gpu-box", chats });
    const question = fullQuestion(start, error, at);
    expect(question && sent(question)).toEqual([
      "POST /v1/chats/c_a/end",
      "POST /v1/projects/dash/chats",
    ]);
    expect(question?.act).toBe("End “Plans” (web)");
    expect(question?.others?.map(sent)).toEqual([
      ["POST /v1/chats/c_b/end", "POST /v1/projects/dash/chats"],
    ]);
    expect(question?.others?.[0]?.requests[1]?.body).toEqual({ message: "What is going on?" });
    expect(question?.others?.[0]?.act).toBe(`End “${"x".repeat(29)}…” (api)`);
    // The view doesn't know another project's chats: it stands while the place does.
    expect(question && questionStands(question, [], at)).toBe(true);
    expect(question && questionStands(question, [], { ...at, chat: "c_2" })).toBe(false);
    expect(chatFailed(start, error, NOW).text).toBe(
      `Couldn't open a chat: gpu-box has as many open chats as it may: “Plans” in web, “${"x".repeat(60)}” in api.`,
    );
    for (const other of [refused("at_capacity", "full"), refused("accounts_exhausted", "…")]) {
      expect(fullQuestion(start, other, at)).toBeNull();
    }
  });

  test("what is typed after Send goes to the new chat; the message sent stays until it is answered", () => {
    const moved = carriedOver("Hi and more", "", "Hi");
    expect(moved).toEqual({ next: "Hi", chat: " and more" });
    // Again, with more typed there, and once it is answered: nothing is lost or doubled.
    expect(carriedOver(moved.next, moved.chat, "Hi")).toEqual(moved);
    expect(carriedOver("", moved.chat, "")).toEqual({ next: "", chat: " and more" });
    expect(carriedOver("Typed before", "!", "")).toEqual({ next: "", chat: "Typed before!" });
  });

  test("the chat New chat starts is the open one that wasn't there", () => {
    const before = new Set(["c_1"]);
    expect(startedChat([chat()], before)).toBeNull();
    expect(startedChat([ended({ id: "c_2" }), chat()], before)).toBeNull();
    expect(startedChat([chat({ id: "c_2" }), ended()], before)).toBe("c_2");
  });

  test("a chat that had ended already doesn't stop the new one", () => {
    const [end, start] = startQuestion(newChatRequest("dash"), [chat()], at)?.requests ?? [];
    if (!end || !start) throw new Error("no requests");
    expect(alreadyEnded(end, refused("chat_ended"))).toBe(true);
    expect(alreadyEnded(end, refused("node_unavailable"))).toBe(false);
    expect(alreadyEnded(start, refused("chat_ended"))).toBe(false);
  });
});

describe("what came of an action", () => {
  const at = { project: "dash", chat: "c_1" };

  test("a line shows only where its chat does", () => {
    const failed = chatFailed(sendRequest(chat(), "Hi"), refused("chat_ended"), NOW);
    expect(failed.text).toBe("Not sent: the chat has ended. Reopen it to go on.");
    expect(showsOutcome(failed, at)).toBe(true);
    expect(showsOutcome(failed, { ...at, chat: "c_2" })).toBe(false);
    expect(showsOutcome(failed, { project: "other", chat: "c_1" })).toBe(false);
    // New chat's is about the project.
    const open = chatFailed(newChatRequest("dash"), refused("at_capacity", "dash is full"), NOW);
    expect(open).toMatchObject({ text: "Couldn't open a chat: dash is full.", chat: null });
    expect(showsOutcome(open, { ...at, chat: null })).toBe(true);
    expect(showsOutcome(open, { project: "other", chat: null })).toBe(false);
  });

  test("a chat of another project that can't be ended says so where that was asked", () => {
    const chats = [{ id: "c_a", title: "Plans", project: "web" }];
    for (const [start, place] of [
      [newChatRequest("dash", "Hi"), { ...at, chat: null }],
      [reopenRequest(ended()), at],
    ] as const) {
      const full = refused("at_capacity", "full", { node: "gpu-box", chats });
      const [end] = fullQuestion(start, full, place)?.requests ?? [];
      if (!end) throw new Error("no requests");
      const failed = chatFailed(end, refused("node_unavailable", "gpu-box is off"), NOW, {
        asked: place,
      });
      expect(failed).toEqual({
        text: "Couldn't end “Plans”: gpu-box is off.",
        error: true,
        ...place,
      });
      expect(showsOutcome(failed, place)).toBe(true);
      expect(showsOutcome(failed, { project: "web", chat: "c_a" })).toBe(false);
    }
  });

  test("New chat's refusal shows with any chat of the project, wherever it was asked for", () => {
    const failed = chatFailed(newChatRequest("dash"), refused("chat_open"), NOW, { asked: at });
    expect(showsOutcome(failed, { ...at, chat: "c_2" })).toBe(true);
  });

  test("a used up pool says until when, in local time", () => {
    const until = new Date(2026, 11, 1, 15, 0).toISOString();
    const error = refused("accounts_exhausted", "…", { until });
    expect(chatFailed(reopenRequest(ended()), error, NOW).text).toBe(
      "Couldn't reopen “Why is it stuck?”: no account of the pool is free until 15:00.",
    );
    const never = refused("accounts_exhausted", "no account fits");
    expect(chatFailed(newChatRequest("dash"), never, NOW).text).toContain("no account fits.");
  });

  test("a start that is refused after the open chat was ended says both", () => {
    const question = startQuestion(newChatRequest("dash"), [chat()], at);
    const [end, start] = question?.requests ?? [];
    if (!end || !start) throw new Error("no requests");
    const failed = chatFailed(start, refused("at_capacity", "dash is full"), NOW, {
      before: end,
    });
    expect(failed).toMatchObject({
      text: "Ended “Why is it stuck?”. Couldn't open a chat: dash is full.",
      error: true,
      chat: null,
    });
  });

  test("what worked, unless the chat shows it", () => {
    expect(chatDone(sendRequest(chat(), "Hi"))).toBeNull();
    expect(chatDone(newChatRequest("dash"))).toBeNull();
    expect(chatDone(renameRequest(chat(), "Plans"))?.text).toBe("Renamed to “Plans”.");
    const [gone] = deleteQuestion(chat()).requests;
    // The chat is gone, so its line stays with the project.
    expect(gone && chatDone(gone)).toMatchObject({ chat: null, project: "dash" });
  });

  test("an answer leads to its chat only from where it was asked for", () => {
    const opened = { chat: chat({ id: "c_new" }) };
    const start = newChatRequest("dash");
    expect(goesTo(start, opened, at, at)).toBe("c_new");
    expect(goesTo(start, opened, at, { ...at, chat: "c_2" })).toBeUndefined();
    const other = { project: "other", chat: "c_1" };
    expect(goesTo(start, opened, at, other)).toBeUndefined();
    expect(goesTo(start, opened, other, other)).toBeUndefined();
    const [gone] = deleteQuestion(chat()).requests;
    if (!gone) throw new Error("no request");
    expect(goesTo(gone, {}, at, at)).toBeNull();
    expect(goesTo(gone, {}, at, { ...at, chat: "c_2" })).toBeUndefined();
    expect(goesTo(sendRequest(chat(), "Hi"), opened, at, at)).toBeUndefined();
  });
});
