/**
 * The project's chat (spec §3.1 Chat, §9.3): its chats in a list, the shown
 * one's messages, what it does now, and the input. board-view shows it
 * instead of the board with `props: {project, view: "chat"}`, or `{chat}`
 * for one chat.
 *
 * The list, read again on every change of a chat, says how the chats stand;
 * the messages are read a few at a time, only those after the last one held.
 * Whatever arrives late is for the chat it was asked for: a read for another
 * chat than the one shown is dropped, an action sends the request it was
 * made with (a question's are those it asked about), and what was typed is
 * kept per chat. The rules are the web board's too (`lib/chat-views.js`).
 */

import { h_flex, Popover, ScrollHandle, TextView, v_flex } from "gpui-base";
import { div } from "gpui-kit";
import { agents, checking, openOverlay, settings, terminals } from "herdr";
import { zoomOf } from "./board.js";
import { goToAgent } from "./lib/board-agent.js";
import { FormFields, formBar, formButton } from "./lib/board-form.js";
import { takeAgentRoute } from "./lib/board-io.js";
import { TICKET_MOD } from "./lib/board-toasts.js";
import {
  alreadyEnded,
  CHAT_ACTION_LABELS,
  CHAT_KEPT,
  CHAT_WAITS,
  carriedOver,
  chatActions,
  chatDone,
  chatEntries,
  chatFailed,
  chatLine,
  chatPath,
  chatStatus,
  chatsPath,
  deleteQuestion,
  endQuestion,
  fullQuestion,
  goesTo,
  lastSeq,
  leftToSend,
  mergeTalk,
  messageProblem,
  newChatKey,
  newChatRequest,
  newTalk,
  questionStands,
  renameRequest,
  reopenRequest,
  samePlace,
  sendRequest,
  shownChat,
  showsOutcome,
  startedChat,
  startQuestion,
  talkPath,
  titleProblem,
} from "./lib/chat-views.js";

/** @typedef {import("./lib/chat-views.js").ChatView} ChatView */
/** @typedef {import("./lib/chat-views.js").ChatTalk} ChatTalk */
/** @typedef {import("./lib/chat-views.js").ChatRequest} ChatRequest */
/** @typedef {import("./lib/chat-views.js").ChatQuestion} ChatQuestion */
/** @typedef {import("./lib/chat-views.js").ChatOutcome} ChatOutcome */
/** @typedef {import("./lib/chat-views.js").ChatSubject} ChatSubject */

const SMALL = 12;
const LIST_W = 220;
/** Narrower than this, in written px, the list stands above the messages. */
const NARROW = 620;
/**
 * The most messages drawn at once: the app interrupts a draw that takes too
 * long (at some 2,500 messages), and a chat's length has no limit.
 */
const DRAWN = 300;
/** How many Show earlier and Show later go on by; the rest of {@link DRAWN} stays in view. */
const STEP = 200;
/** How often a failed read is tried again. */
export const CHAT_RETRY_MS = 15_000;

/** What the bar says while a request is under way; opening may take a while. */
const DOING = {
  new: "Starting a chat…",
  send: "Sending…",
  reopen: "Reopening the chat…",
  rename: "Renaming…",
  end: "Ending the chat…",
  delete: "Deleting the chat…",
};

/** The theme's colour of each tone of the status line. */
const TONES = {
  working: "working",
  waiting: "muted",
  blocked: "blocked",
  failed: "blocked",
  ended: "dim",
};

export class ChatPanel {
  /**
   * @param {string | null} slug
   * @param {import("./lib/board-client.js").BoardClient} client
   * @param {{ handle: any; chat: string | null; configPath: string | null }} options `handle`: the
   *   panel's focus handle. `chat`: the chat to show; null for the open one, else the newest.
   */
  constructor(slug, client, { handle, chat, configPath }) {
    this.slug = slug;
    this.client = client;
    this.handle = handle;
    this.configPath = configPath;
    /** @type {import("./lib/board-client.js").Resource<{ chats: ChatView[] }>} */
    this.list = client.resource(slug === null ? null : chatsPath(slug), {
      affects: (c) => c.kind === "chat" && c.project === this.slug,
    });
    /**
     * The chat asked for without its project, read to find that.
     * @type {import("./lib/board-client.js").Resource<{ chat: ChatView }>}
     */
    this.found = client.resource(slug === null && chat !== null ? chatPath(chat) : null, {
      affects: () => false,
    });
    /** @type {string | null} The chat asked for, until its project is known. */
    this.asked = chat;
    /** @type {Date | null} When the list was loaded that the messages follow. */
    this.followed = null;
    /** @type {ChatTalk | null} The shown chat and its messages; null while the project has none. */
    this.talk = null;
    /** @type {number | null} How many messages there are up to the last one drawn; null for the latest. */
    this.end = null;
    /** The read of the shown chat's messages; replaced with the chat, so an older one is dropped. */
    this.reader = { busy: false, again: false };
    /** @type {string | null} Why the messages couldn't be read. */
    this.unread = null;
    /** @type {Map<string, string>} What is typed and not sent, by chat, or by `newChatKey`. */
    this.typed = new Map();
    /** @type {ChatSubject | null} The chat being renamed. */
    this.renaming = null;
    /** @type {ChatQuestion | null} */
    this.question = null;
    /** @type {ChatOutcome | null} */
    this.outcome = null;
    /** @type {ChatRequest | null} The request under way. */
    this.busy = null;
    /** @type {string | null} The project it was asked for in; it may be about another's chat. */
    this.busyIn = null;
    /**
     * A New chat that may still move the view to its chat: where it was asked
     * for, and the chats there were. Null once the view showed anything else
     * (`show`), as it moved there or the person went elsewhere: they aren't
     * moved again.
     * @type {{ from: import("./lib/chat-views.js").ChatPlace; before: Set<string> } | null}
     */
    this.opening = null;
    /** Its first message, and under what that is kept, until the engine has answered. */
    this.first = { key: "", text: "" };
    this.menuOpen = false;
    this.narrow = false;
    this.scroll = ScrollHandle.new();

    this.fields = new FormFields({
      edit: (field, text, cx) => this.edit(field, text, cx),
      submit: (cx) => this.rename(cx),
      leave: (field) => this.leaveField(field),
    });
    this.fields.add("message", "Write a message (⌘Enter sends it)", 3);
    this.fields.add("title", "The chat's title");
    if (slug !== null && chat !== null) this.show(chat);
    if (checking()) this.preview();
  }

  release() {
    this.fields.release();
    this.scroll.release();
  }

  /** `herdr-app check` has no engine: two chats, one of them very long, and something of everything. */
  preview() {
    const LONG = 5_000;
    const at = "2026-12-01T08:00:00Z";
    const run = {
      id: "r_check",
      state: "blocked",
      node: "self",
      terminal: "t1",
      started_at: at,
      ended_at: null,
    };
    const chat = (id, more) => ({
      id,
      title: "Check",
      project: "check",
      created: at,
      updated: at,
      open: false,
      agent: null,
      runs: [run],
      last_seq: LONG + 6,
      queued: [LONG + 5],
      ...more,
    });
    this.slug = "check";
    const open = chat("c_000000000001", { open: true, agent: "blocked" });
    const ended = chat("c_000000000002", {});
    this.list.data = { chats: [open, ended] };
    this.show(open.id);
    const message = (seq, from, more) => ({ seq, at, from, text: "Check", run: run.id, ...more });
    const messages = [
      ...Array.from({ length: LONG }, (_, i) => message(i + 1, i % 2 === 0 ? "person" : "agent")),
      message(LONG + 1, "person"),
      message(LONG + 2, "agent", { text: "**Check**" }),
      message(LONG + 3, "engine", { about: { kind: "draft", draft: "check" } }),
      message(LONG + 4, "engine", { about: { kind: "blocked" } }),
      message(LONG + 5, "person"),
      message(LONG + 6, "agent"),
    ];
    this.talk = mergeTalk(newTalk("check", open.id), { chat: open, messages }, 0).talk;
    // Not the last one, so that Show later is drawn too.
    this.end = messages.length - 1;
    this.renaming = open;
    this.question = startQuestion(newChatRequest("check"), [open], this.place());
    this.menuOpen = true;
  }

  // ── What is shown ──────────────────────────────────────────────────────────

  /** The project's chats as last read, newest first; undefined while loading. */
  chats() {
    return this.list.data?.chats;
  }

  /** The shown chat as the list has it; undefined when it is gone (or still loading). */
  chat() {
    return this.talk === null ? undefined : shownChat(this.chats() ?? [], this.talk.id);
  }

  /** What the view shows, for the rules of what belongs there. */
  place() {
    return { project: this.slug ?? "", chat: this.talk?.id ?? null };
  }

  /** Whether the project of the chat asked for is still to be found, or can't be. */
  finding() {
    return this.slug === null && this.asked !== null;
  }

  /** Shows a project's chat: the open one, else the newest, or `chat`. */
  moveTo(slug, cx, chat = null) {
    this.slug = slug;
    this.asked = null;
    this.list.moveTo(chatsPath(slug));
    this.followed = null;
    this.show(chat);
    cx.spawn(async (cx) => {
      await this.reload();
      cx.notify();
    });
  }

  /** @param {string | null} id */
  show(id) {
    this.opening = null;
    this.talk = id === null || this.slug === null ? null : newTalk(this.slug, id);
    this.end = null;
    this.reader = { busy: false, again: false };
    this.unread = null;
    this.question = null;
    this.renaming = null;
    this.menuOpen = false;
    this.carry();
    this.fields.show("message", this.text());
  }

  /** The person goes to another chat of the list. */
  go(id, cx) {
    if (id === this.talk?.id) {
      this.question = null;
      return cx.notify();
    }
    this.show(id);
    cx.notify();
    cx.spawn(async (cx) => {
      await this.read();
      cx.notify();
    });
  }

  // ── Following the engine ───────────────────────────────────────────────────

  /** After a load of the client: the messages follow the list. */
  async sync(cx) {
    const project = this.found.data?.chat.project;
    if (this.finding() && project !== undefined) return this.moveTo(project, cx, this.asked);
    if (this.list.loadedAt === this.followed) return;
    await this.follow();
    cx.notify();
  }

  /** Reads the list again, and the messages after it. */
  async reload() {
    await this.list.reload();
    await this.follow();
  }

  async follow() {
    this.followed = this.list.loadedAt;
    const chats = this.chats();
    if (chats === undefined) return;
    if (this.talk === null) {
      const first = shownChat(chats, null);
      // From now on it stays on this chat, also when it ends or another opens.
      if (first !== undefined) this.show(first.id);
    }
    if (this.opening !== null && samePlace(this.opening.from, this.place())) {
      // The chat that starts shows what it waits for.
      const started = startedChat(chats, this.opening.before);
      if (started !== null) this.show(started);
    }
    if (this.question !== null && !questionStands(this.question, chats, this.place())) {
      this.question = null;
    }
    await this.read();
  }

  /** Every {@link CHAT_RETRY_MS}: a read that failed is tried again. */
  retry(cx) {
    if ((this.unread === null && this.list.error === null) || this.reader.busy) return;
    cx.spawn(async (cx) => {
      await this.reload();
      cx.notify();
    });
  }

  /**
   * Reads the shown chat's messages after the last one held; once more when
   * that was asked for meanwhile, also after a failure.
   */
  async read() {
    const reader = this.reader;
    if (reader.busy) {
      reader.again = true;
      return;
    }
    reader.busy = true;
    try {
      do {
        reader.again = false;
        await this.readOnce(reader);
      } while (reader.again && reader === this.reader);
    } finally {
      reader.busy = false;
    }
  }

  async readOnce(/** @type {ChatPanel["reader"]} */ reader) {
    try {
      const chat = this.chat();
      // An invalid file's messages can't be read; the status line says so.
      if (this.talk === null || chat?.problem !== undefined) return;
      // One that is gone isn't asked for.
      if (chat === undefined && this.chats() !== undefined) return;
      let after = lastSeq(this.talk);
      for (;;) {
        const answer = /** @type {import("./lib/chat-views.js").ChatDetail} */ (
          await this.client.get(talkPath(this.talk.id, after))
        );
        // Another chat is shown by now.
        if (reader !== this.reader || this.talk === null) return;
        const { talk, reread } = mergeTalk(this.talk, answer, after);
        this.take(talk);
        if (!reread || after === 0) break;
        after = 0;
      }
      this.unread = null;
    } catch (error) {
      if (reader === this.reader) this.unread = textOf(error);
    }
  }

  /** Takes in a read; the messages stay at their end if they were there. */
  take(/** @type {ChatTalk} */ talk) {
    const { scroll } = this;
    const atEnd =
      scroll.offset().y + scroll.viewport_size().height >= scroll.content_size().height - 1;
    const first = lastSeq(/** @type {ChatTalk} */ (this.talk)) === 0;
    const more = lastSeq(talk) !== lastSeq(/** @type {ChatTalk} */ (this.talk));
    this.talk = talk;
    if (more && this.end === null && (first || atEnd)) this.toEnd();
  }

  /** Which of the messages are drawn: from `from`, up to but without `to`. */
  drawn() {
    const count = this.talk?.messages.length ?? 0;
    const to = Math.min(this.end ?? count, count);
    return { from: Math.max(0, to - DRAWN), to, count };
  }

  /** Shows the latest messages, scrolled to their end. */
  toEnd() {
    this.end = null;
    const { from, to } = this.drawn();
    // The element after the last message (`messages`), with Show earlier before the first.
    this.scroll.scroll_to_item(to - from + (from > 0 ? 1 : 0));
  }

  /** Show earlier and Show later: what was next to the button stays in view. */
  move(/** @type {"earlier" | "later"} */ way, cx) {
    const { from, to, count } = this.drawn();
    const end = way === "earlier" ? Math.max(DRAWN, to - STEP) : to + STEP;
    this.end = end < count ? end : null;
    const now = this.drawn();
    const kept = way === "earlier" ? from : to - 1;
    this.scroll.scroll_to_item(kept - now.from + (now.from > 0 ? 1 : 0));
    cx.notify();
  }

  // ── The person's actions ───────────────────────────────────────────────────

  edit(field, text, cx) {
    if (field === "title") return cx.notify();
    const key = this.typingIn();
    if (key === null) return;
    const before = this.typed.get(key) ?? "";
    this.typed.set(key, text);
    // Each redraw draws every message: only when the typing changes what is drawn.
    const drawn = (/** @type {string} */ t) => `${t.trim() === ""} ${messageProblem(t)}`;
    if (drawn(before) !== drawn(text)) cx.notify();
  }

  /** Esc in a field: leaves it; in the title's, it gives up the rename. */
  leaveField(/** @type {string} */ field) {
    if (field === "title") this.renaming = null;
    this.handle.focus();
  }

  /** What the message field is for: the shown chat, or the project's first one. */
  typingIn() {
    if (this.talk !== null) return this.talk.id;
    return this.slug === null ? null : newChatKey(this.slug);
  }

  /** What is typed there. */
  text() {
    const key = this.typingIn();
    return (key !== null && this.typed.get(key)) || "";
  }

  send(cx) {
    const chat = this.chat();
    const text = this.text();
    if (this.talk === null && this.slug !== null) {
      if (text.trim() === "" || messageProblem(text) !== null) return;
      return this.start(newChatRequest(this.slug, text), cx);
    }
    if (chat === undefined || !chatActions(chat).includes("send")) return;
    if (text.trim() === "" || messageProblem(text) !== null) return;
    this.run([sendRequest(chat, text)], cx);
  }

  /** New chat or Reopen: with another chat open, asks first (§9.3). */
  start(/** @type {ChatRequest} */ request, cx) {
    const chats = this.chats();
    if (chats === undefined || this.busy !== null) return;
    const question = startQuestion(request, chats, this.place());
    if (question === null) this.run([request], cx);
    else this.ask(question, cx);
  }

  ask(/** @type {ChatQuestion} */ question, cx) {
    this.question = question;
    this.menuOpen = false;
    this.outcome = null;
    // So that Enter and Esc answer it.
    this.handle.focus();
    cx.notify();
  }

  startRename(/** @type {ChatView} */ chat, cx) {
    this.renaming = chat;
    this.menuOpen = false;
    this.outcome = null;
    this.fields.show("title", chat.title);
    this.fields.focus("title");
    cx.notify();
  }

  rename(cx) {
    const title = this.fields.text("title");
    if (this.renaming === null || titleProblem(title) !== null) return;
    this.run([renameRequest(this.renaming, title)], cx);
  }

  /**
   * Sends requests in order, as they are; the first that fails is the last.
   *
   * @param {readonly ChatRequest[]} requests
   */
  run(requests, cx) {
    const first = requests[0];
    if (this.busy !== null || first === undefined) return;
    const asked = this.place();
    this.busy = first;
    this.busyIn = asked.project;
    this.outcome = null;
    this.question = null;
    if (requests.some((r) => r.action === "new")) {
      this.opening = { from: asked, before: new Set((this.chats() ?? []).map((c) => c.id)) };
    }
    cx.notify();
    cx.spawn(async (cx) => {
      /** @type {{ request: ChatRequest; answer: unknown } | null} */
      let last = null;
      for (const request of requests) {
        this.busy = request;
        try {
          if (request.action === "new") {
            const text = String(request.body?.message ?? "");
            this.first = { key: newChatKey(request.project), text };
          }
          const answer = await this.client.request(request.method, request.path, request.body);
          last = { request, answer };
          this.did(request);
        } catch (error) {
          if (requests.length > 1 && alreadyEnded(request, error)) continue;
          const before = last?.request;
          this.outcome = chatFailed(request, error, new Date(), { asked, before });
          last = null;
          // A chat that opens from now on is another one.
          this.opening = null;
          this.first = { key: "", text: "" };
          this.carry();
          if (samePlace(asked, this.place())) {
            this.question = fullQuestion(request, error, asked);
            // So that Enter and Esc answer it.
            if (this.question !== null) this.handle.focus();
          }
          break;
        }
      }
      await this.list.reload();
      const stays = last === null || (last.request.action === "new" && this.opening === null);
      const to = stays ? undefined : goesTo(last.request, last.answer, asked, this.place());
      if (to !== undefined && to !== this.talk?.id) this.show(to);
      await this.follow();
      this.busy = null;
      this.opening = null;
      cx.notify();
    });
  }

  /** What a request that worked changes here. */
  did(/** @type {ChatRequest} */ request) {
    const { action, chat } = request;
    this.outcome = chatDone(request);
    if (action === "new") {
      this.first = { key: "", text: "" };
      this.sent(newChatKey(request.project), request.body?.message);
      return this.carry();
    }
    if (chat === null) return;
    if (action === "delete") this.typed.delete(chat);
    if (action === "rename" && this.renaming?.id === chat) this.renaming = null;
    if (action !== "send") return;
    this.sent(chat, request.body?.text);
    // What was sent is among the latest.
    if (this.talk?.id === chat && this.end !== null) this.toEnd();
  }

  /** Takes what was sent out of what is typed there. */
  sent(/** @type {string} */ key, /** @type {unknown} */ text) {
    if (typeof text !== "string") return;
    const left = leftToSend(this.typed.get(key) ?? "", text);
    this.typed.set(key, left);
    if (this.typingIn() === key) this.fields.show("message", left);
  }

  /** What is typed for the project's next chat goes to the chat shown, but for a message on its way. */
  carry() {
    if (this.talk === null || this.slug === null) return;
    const key = newChatKey(this.slug);
    const { id } = this.talk;
    const sent = this.first.key === key ? this.first.text : "";
    const typed = carriedOver(this.typed.get(key) ?? "", this.typed.get(id) ?? "", sent);
    this.typed.set(key, typed.next);
    this.typed.set(id, typed.chat);
    this.fields.show("message", typed.chat);
  }

  /** "Go to agent" (§7.10) on a run of the shown chat. */
  goToAgent(/** @type {string} */ id, cx) {
    const chat = this.chat();
    const run = chat?.runs.find((r) => r.id === id);
    if (chat === undefined || run === undefined || checking()) return;
    const app = { terminals: terminals(), agents: agents() };
    const problem = takeAgentRoute(goToAgent({ ...run, ticket: null }, app));
    this.outcome =
      problem === null
        ? null
        : { text: problem, error: true, project: chat.project, chat: chat.id };
    cx.notify();
  }

  /** The draft view (§9.1) on a draft the chat proposed. */
  openDraft(/** @type {string} */ draft) {
    if (checking()) return;
    openOverlay({
      mod: TICKET_MOD,
      kind: "dialog",
      modal: true,
      width: 760,
      height: 0.85,
      props: { draft, ...(this.configPath !== null && { client_toml: this.configPath }) },
    });
  }

  key(e, cx) {
    if (this.question !== null) {
      // Both keep things as they are.
      if (e.key !== "escape" && e.key !== "enter") return;
      this.question = null;
    } else if (e.key === "enter" && (e.modifiers.platform || e.modifiers.control)) {
      this.send(cx);
    } else return;
    cx.stop_propagation();
    cx.notify();
  }

  // ── Drawing ────────────────────────────────────────────────────────────────

  render(t) {
    return v_flex()
      .id("chat")
      .track_focus(this.handle)
      .size_full()
      .min_h(0)
      .bg(t.canvas)
      .text_color(t.foreground)
      .text_size(13)
      .on_key_down((e, cx) => this.key(e, cx))
      .on_size_change((size, cx) => {
        const narrow = size.width / zoomOf(settings()) < NARROW;
        if (narrow === this.narrow) return;
        this.narrow = narrow;
        cx.notify();
      })
      .child(
        (this.narrow ? v_flex() : h_flex().items_stretch())
          .flex_1()
          .min_h(0)
          .child(this.lines(t))
          .child(v_flex().id("chat-shown").flex_1().min_w(0).min_h(0).children(this.shown(t))),
      );
  }

  /** The project's chats, and New chat. */
  lines(t) {
    const chats = this.chats() ?? [];
    return v_flex()
      .id("chat-list")
      .flex_none()
      .when(this.narrow, (el) => el.w_full().max_h(150).border_b(1))
      .when(!this.narrow, (el) => el.w(LIST_W).border_r(1))
      .border_color(t.border)
      .bg(t.chrome)
      .overflow_y_scrollbar()
      .p(8)
      .gap(2)
      .child(
        h_flex()
          .flex_none()
          .pb(6)
          .gap(8)
          .items_center()
          .child(
            div()
              .flex_1()
              .min_w(0)
              .truncate()
              .font_semibold()
              .child(`Chat · ${this.slug ?? ""}`),
          )
          .child(
            formButton(
              t,
              "chat-new",
              CHAT_ACTION_LABELS.new,
              (cx) => {
                if (this.slug === null) return;
                // What is typed for the first chat goes with it.
                const text = this.talk === null ? this.text() : "";
                if (messageProblem(text) === null) this.start(newChatRequest(this.slug, text), cx);
              },
              { disabled: this.busy !== null || this.chats() === undefined },
            ),
          ),
      )
      .children(
        chats.map((chat) => {
          const line = chatLine(chat);
          const on = line.id === this.talk?.id;
          return h_flex()
            .id(`chat-line-${line.id}`)
            .flex_none()
            .px(8)
            .py(4)
            .gap(6)
            .items_center()
            .rounded(5)
            .cursor_pointer()
            .when(on, (el) => el.bg(t.selected))
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.go(line.id, cx))
            .child(div().flex_1().min_w(0).truncate().child(line.title))
            .child(
              div()
                .flex_none()
                .text_size(SMALL)
                .text_color(line.open ? t.working : t.dim)
                .child(line.state),
            );
        }),
      );
  }

  /** The shown chat, from its title to its input; or why there is none. */
  shown(t) {
    const note = (text, error = false) =>
      div()
        .flex_1()
        .p(16)
        .text_color(error ? t.blocked : t.dim)
        .child(text);
    const { error } = this.slug === null ? this.found : this.list;
    const chats = this.chats();
    const chat = this.chat();
    const bar = this.bar(t);
    if (chats === undefined) {
      return [note(error?.message ?? this.client.state.error ?? "Loading…", error !== null)];
    }
    // The list as last read still stands while the engine can't be read.
    const { status, error: lost } = this.client.state;
    const old = error?.message ?? (status === "live" || status === "starting" ? null : lost);
    const stale = old === null ? [] : [this.warning(t, old)];
    if (this.talk === null) {
      const text =
        "No chats yet. Ask an agent about this project's tickets, or have it propose new ones as a draft.";
      return [...stale, note(text), ...bar, ...this.composer(t)];
    }
    if (chat === undefined) return [...stale, note("This chat is gone."), ...bar];
    const unread =
      this.unread === null ? [] : [this.warning(t, `Its messages can't be read: ${this.unread}`)];
    return [
      this.head(t, chat),
      ...stale,
      this.messages(t, chat),
      ...unread,
      this.status(t, chat),
      ...bar,
      ...this.input(t, chat),
    ];
  }

  warning(t, text) {
    return div().flex_none().px(16).py(4).text_size(SMALL).text_color(t.blocked).child(text);
  }

  hint(t, text) {
    return div().flex_none().px(16).py(4).text_size(SMALL).text_color(t.muted).child(text);
  }

  /** The title with the chat's menu, or the field to rename it. */
  head(t, /** @type {ChatView} */ chat) {
    const row = h_flex()
      .flex_none()
      .px(16)
      .py(8)
      .gap(8)
      .items_center()
      .border_b(1)
      .border_color(t.border);
    if (this.renaming !== null) {
      const problem = titleProblem(this.fields.text("title"));
      return v_flex()
        .flex_none()
        .child(
          row
            .child(
              div()
                .flex_1()
                .min_w(0)
                .child(this.fields.control(t, "title", problem !== null)),
            )
            .child(
              formButton(t, "chat-rename-cancel", "Cancel", (cx) => {
                this.leaveField("title");
                cx.notify();
              }),
            )
            .child(
              formButton(
                t,
                "chat-rename-save",
                CHAT_ACTION_LABELS.rename,
                (cx) => this.rename(cx),
                {
                  primary: true,
                  disabled: this.busy !== null || problem !== null,
                },
              ),
            ),
        )
        .children(problem === null ? [] : [this.warning(t, problem)]);
    }
    const title = div().flex_1().min_w(0).truncate().font_semibold().child(chat.title);
    return row.child(title).child(this.menu(t, chat));
  }

  menu(t, /** @type {ChatView} */ chat) {
    const does = {
      rename: (cx) => this.startRename(chat, cx),
      end: (cx) => this.ask(endQuestion(chat), cx),
      delete: (cx) => this.ask(deleteQuestion(chat), cx),
    };
    const offered = chatActions(chat).filter((action) => action in does);
    if (offered.length === 0) return div();
    return Popover.new("chat-menu")
      .open(this.menuOpen)
      .on_open_change((open, cx) => {
        this.menuOpen = open;
        cx.notify();
      })
      .trigger(
        div()
          .id("chat-menu-trigger")
          .px(8)
          .rounded(4)
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .tooltip("Rename, end or delete this chat")
          .child("⋯"),
      )
      .content(
        v_flex()
          .id("chat-menu-items")
          .mt(4)
          .min_w(140)
          .p(4)
          .rounded(6)
          .bg(t.popover)
          .border(1)
          .border_color(t.border)
          .children(
            offered.map((action) =>
              div()
                .id(`chat-${action}`)
                .px(8)
                .py(5)
                .rounded(4)
                .text_color(action === "rename" ? t.foreground : t.blocked)
                .when(this.busy !== null, (el) => el.opacity(0.45))
                .when(this.busy === null, (el) =>
                  el
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      cx.stop_propagation();
                      does[action](cx);
                    }),
                )
                .child(CHAT_ACTION_LABELS[action]),
            ),
          ),
      );
  }

  messages(t, /** @type {ChatView} */ chat) {
    const now = new Date();
    const { from, to, count } = this.drawn();
    const more = (/** @type {"earlier" | "later"} */ way) =>
      h_flex()
        .flex_none()
        .justify_center()
        .child(formButton(t, `chat-${way}`, `Show ${way}`, (cx) => this.move(way, cx)));
    return (
      v_flex()
        .id(`chat-messages-${chat.id}`)
        .track_scroll(this.scroll)
        .flex_1()
        .min_h(0)
        .overflow_y_scrollbar()
        .p(16)
        .gap(12)
        .children(from > 0 ? [more("earlier")] : [])
        .children(
          chatEntries(this.talk?.messages.slice(from, to) ?? [], chat).map((entry) =>
            this.entry(t, chat, entry, now),
          ),
        )
        .children(to < count ? [more("later")] : [])
        // What `take` scrolls to: the end, however long the last message is.
        .child(div().flex_none().h(1))
    );
  }

  /** @param {import("./lib/chat-views.js").ChatEntry} entry */
  entry(t, chat, entry, now) {
    const { link } = entry;
    const note = entry.from === "engine";
    return v_flex()
      .id(`chat-message-${entry.seq}`)
      .flex_none()
      .w_full()
      .min_w(0)
      .gap(3)
      .when(entry.from === "person", (el) => el.px(10).py(8).rounded(6).bg(t.surface))
      .when(note, (el) => el.text_size(SMALL).text_color(t.muted))
      .child(
        h_flex()
          .gap(8)
          .text_size(SMALL)
          .text_color(t.dim)
          .child(div().font_semibold().child(entry.name))
          .child(timeText(entry.at, now))
          .when(entry.waits, (el) =>
            el.child(div().id(`chat-waits-${entry.seq}`).text_color(t.working).child(CHAT_WAITS)),
          ),
      )
      .child(
        entry.markdown
          ? TextView.markdown(`chat-text-${chat.id}-${entry.seq}`, entry.text)
              .raw_html(false)
              .selectable(true)
          : div().w_full().min_w(0).child(entry.text),
      )
      .when(link !== null, (el) =>
        el.child(
          h_flex().child(
            formButton(t, `chat-link-${entry.seq}`, link?.label ?? "", (cx) => {
              if (link === null) return;
              if ("draft" in link) this.openDraft(link.draft);
              else this.goToAgent(link.run, cx);
            }),
          ),
        ),
      );
  }

  /** The line under the messages: what the chat does. */
  status(t, /** @type {ChatView} */ chat) {
    const { text, tone, agent } = chatStatus(chat, new Date());
    return h_flex()
      .id("chat-status")
      .flex_none()
      .px(16)
      .py(6)
      .gap(8)
      .items_center()
      .text_size(SMALL)
      .child(
        div()
          .flex_1()
          .min_w(0)
          .text_color(t[TONES[tone]] ?? t.muted)
          .child(text),
      )
      .when(agent !== null, (el) =>
        el.child(
          formButton(t, "chat-agent", "Go to agent", (cx) => {
            if (agent !== null) this.goToAgent(agent, cx);
          }),
        ),
      );
  }

  /** The question, after the refusal it answers, if any; else what is under way, else what came of the last action. */
  bar(t) {
    const { question, busy, outcome } = this;
    if (question !== null) {
      const why = outcome === null ? [] : [formBar(t, outcome, [])];
      return [...why, this.questionBar(t, question)];
    }
    if (busy !== null && this.busyIn === this.slug) {
      return [formBar(t, { text: DOING[busy.action], error: false }, [])];
    }
    if (outcome !== null && showsOutcome(outcome, this.place())) return [formBar(t, outcome, [])];
    return [];
  }

  questionBar(t, /** @type {ChatQuestion} */ question) {
    const { go } = question;
    const answers = [
      formButton(t, "chat-keep", question.keep, (cx) => {
        this.question = null;
        cx.notify();
      }),
      ...(go === undefined
        ? []
        : [formButton(t, "chat-go", go.label, (cx) => this.go(go.chat, cx))]),
      ...[question, ...(question.others ?? [])].map(({ act, requests }, i) =>
        formButton(
          t,
          i === 0 ? "chat-confirm" : `chat-confirm-${i + 1}`,
          act,
          (cx) => this.run(requests, cx),
          { danger: true, disabled: this.busy !== null },
        ),
      ),
    ];
    const text = { text: question.text, error: true };
    if (question.others === undefined) return formBar(t, text, answers);
    // Each names a chat: too long to stand beside the text.
    return v_flex()
      .flex_none()
      .child(formBar(t, text, []))
      .child(h_flex().flex_wrap().px(16).pb(8).gap(8).children(answers));
  }

  /** The message field with Send; Reopen in an ended chat; nothing for an invalid file. */
  input(t, /** @type {ChatView} */ chat) {
    const actions = chatActions(chat);
    const row = h_flex().flex_none().px(16).pb(12).pt(4).gap(8).items_end();
    if (actions.includes("reopen")) {
      const reopen = (cx) => this.start(reopenRequest(chat), cx);
      const kept = this.text().trim() === "" ? [] : [this.hint(t, CHAT_KEPT)];
      return [
        ...kept,
        row.child(
          formButton(t, "chat-reopen", CHAT_ACTION_LABELS.reopen, reopen, {
            primary: true,
            disabled: this.busy !== null,
          }),
        ),
      ];
    }
    return actions.includes("send") ? this.composer(t) : [];
  }

  /** The message field with Send. */
  composer(t) {
    const row = h_flex().flex_none().px(16).pb(12).pt(4).gap(8).items_end();
    const problem = messageProblem(this.text());
    return [
      ...(problem === null ? [] : [this.warning(t, problem)]),
      row
        .child(
          div()
            .flex_1()
            .min_w(0)
            .child(this.fields.control(t, "message", problem !== null)),
        )
        .child(
          formButton(t, "chat-send", CHAT_ACTION_LABELS.send, (cx) => this.send(cx), {
            primary: true,
            disabled: this.busy !== null || problem !== null || this.text().trim() === "",
          }),
        ),
    ];
  }
}

/** When a message came, in local time: `18:20` today, else `1 Jan 18:20`. */
function timeText(iso, now) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const pad = (n) => String(n).padStart(2, "0");
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  if (at.toDateString() === now.toDateString()) return time;
  return `${at.getDate()} ${at.toDateString().split(" ")[1]} ${time}`;
}

function textOf(error) {
  return error instanceof Error ? error.message : String(error?.message ?? error);
}
