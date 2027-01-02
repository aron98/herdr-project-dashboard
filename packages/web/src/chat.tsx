/**
 * The Chat page (§3.4, §9.3): a project's chats, and one of them: its
 * messages, what its agent does, and Send. `?id=` names the chat; without
 * it the page shows the open one, else the newest. Answers come with the
 * change feed, a reply at a time, and only the messages the page doesn't
 * have are read.
 *
 * What a chat shows and offers, what is asked first and where an answer
 * belongs are core's rules (`@herdr-board/core/chat-views`), which the board
 * mod's Chat shares.
 */
import { resetText } from "@herdr-board/core/account-views";
import {
  alreadyEnded,
  CHAT_ACTION_LABELS,
  CHAT_KEPT,
  CHAT_TITLE_MAX,
  CHAT_WAITS,
  type ChatAction,
  type ChatDetail,
  type ChatEntry,
  type ChatOutcome,
  type ChatPlace,
  type ChatQuestion,
  type ChatRequest,
  type ChatSubject,
  type ChatTalk,
  type ChatView,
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
} from "@herdr-board/core/chat-views";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";
import { useVisualViewportHeight } from "./agent.tsx";
import { ApiFailure, api, send } from "./api.ts";
import { useCrumbFacts } from "./breadcrumb.tsx";
import { LeaveConfirm, useLeaveGuard } from "./leave.tsx";
import { Markdown } from "./markdown-view.tsx";
import { useResource } from "./resource.ts";
import { agentPath, chatPagePath, draftPath, parseRoute } from "./routes.ts";
import { Confirm, type RunActionMessage } from "./run-actions.tsx";
import "./ticket.css";
import "./chat.css";

export interface ChatPageProps {
  project: string;
  /** The chat asked for; `null` for the open one, else the newest. */
  id: string | null;
  revision: number;
  now: Date;
  /** `replace`: the address of the page shown now, instead of another one after it. */
  navigate: (href: string, options?: { replace?: boolean }) => void;
  onSessionEnded: () => void;
}

/** How near the end, in px, the messages still follow new ones. */
const FOLLOW_PX = 80;

export function ChatPage({ project, id, revision, now, navigate, onSessionEnded }: ChatPageProps) {
  const list = useResource<{ chats: ChatView[] }>(chatsPath(project), revision, onSessionEnded);
  const listed = list.data?.chats ?? null;
  const shown = listed === null ? undefined : shownChat(listed, id);
  const talk = useTalk(shown, revision, onSessionEnded);
  // The chat as its own answer has it, which came with its messages.
  const chat = shown?.problem === undefined ? (talk.data?.chat ?? shown) : shown;
  const chats = (listed ?? []).map((c) => (chat !== undefined && c.id === chat.id ? chat : c));
  // One the address names stays the place when it is gone, so Delete's answer leads away from it.
  const place: ChatPlace = { project, chat: chat?.id ?? id };

  const newKey = newChatKey(project);
  /** What is typed for each chat, and for a project's next one (`newChatKey`), so going to another one and back loses nothing. */
  const [typed, setTyped] = useState<Readonly<Record<string, string>>>({});
  /** The text of each chat's Send that has no answer yet. */
  const [inFlight, setInFlight] = useState<Readonly<Record<string, string>>>({});
  const [question, setQuestion] = useState<ChatQuestion | null>(null);
  const [renaming, setRenaming] = useState<ChatSubject | null>(null);
  const [outcome, setOutcome] = useState<ChatOutcome | null>(null);
  const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
  const sending = useRef(new Set<string>());
  /** What the page shows now; `null` once the person left it. */
  const latest = useRef<{ place: ChatPlace; chats: readonly ChatView[] } | null>(null);
  latest.current = { place, chats };
  useEffect(
    () => () => {
      latest.current = null;
    },
    [],
  );

  const asked = question !== null && questionStands(question, chats, place) ? question : null;
  // A question taken back stays so, also when the page shows its chat again.
  useEffect(() => {
    if (question !== null && asked === null) setQuestion(null);
  }, [question, asked]);
  useEffect(() => {
    if (renaming !== null && renaming.id !== place.chat) setRenaming(null);
  }, [renaming, place.chat]);

  /**
   * A New chat that may still move the page to its chat: where it was asked
   * for, and the chats there were. `null` once the page showed anything else,
   * as it moved there or the person went elsewhere: they aren't moved again.
   */
  const opening = useRef<{ from: ChatPlace; before: ReadonlySet<string> } | null>(null);

  /**
   * Sends requests as they are, in order, until one is refused. `worked`
   * runs at once when the last one did, and `refused` when one didn't, before
   * the page reads the chats again.
   */
  const perform = async (
    requests: readonly ChatRequest[],
    worked?: () => void,
    refused?: () => void,
  ): Promise<void> => {
    const last = requests.at(-1);
    if (last === undefined) return;
    const key = busyKey(last.action, last.chat);
    if (sending.current.has(key)) return;
    sending.current.add(key);
    setBusy(new Set(sending.current));
    setOutcome(null);
    // What a refusal offered goes with the refusal.
    setQuestion((now) => (now?.about === null ? null : now));
    const from = place;
    const message = last.action === "new" ? last.body?.message : undefined;
    const first = typeof message === "string" ? message : "";
    if (first !== "") setInFlight((all) => ({ ...all, [newKey]: first }));
    if (last.action === "new") {
      const known = latest.current?.chats ?? chats;
      opening.current = { from, before: new Set(known.map((c) => c.id)) };
      // `/chat` alone is the open chat's address: Back to it would lead to the new one.
      if (id === null && from.chat !== null) {
        navigate(chatPagePath(project, from.chat), { replace: true });
      }
    }
    try {
      let answer: unknown;
      let before: ChatRequest | undefined;
      for (const request of requests) {
        try {
          answer = await send(request.method, request.path, request.body);
          before = request;
        } catch (error) {
          if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
          if (request !== last && alreadyEnded(request, error)) continue;
          // A chat that opens from now on is another one.
          if (last.action === "new") opening.current = null;
          setOutcome(chatFailed(request, error, new Date(), { asked: from, before }));
          if (latest.current !== null && samePlace(from, latest.current.place)) {
            setQuestion(fullQuestion(request, error, from));
          }
          refused?.();
          await list.reload();
          return;
        }
      }
      setOutcome(chatDone(last));
      if (first !== "") {
        // Both at once: what is left is no longer weighed against the message.
        setText(newKey, (now) => leftToSend(now, first));
        setInFlight(({ [newKey]: _, ...rest }) => rest);
      }
      worked?.();
      // The list has a new chat by the time its own address opens.
      if (last.action !== "send") await list.reload();
      if (latest.current === null || (last.action === "new" && opening.current === null)) return;
      const next = goesTo(last, answer, from, latest.current.place);
      if (next !== undefined) navigate(chatPagePath(project, next));
    } finally {
      if (last.action === "new") {
        opening.current = null;
        setInFlight(({ [newKey]: _, ...rest }) => rest);
      }
      sending.current.delete(key);
      setBusy(new Set(sending.current));
      if (latest.current !== null) await talk.reload();
    }
  };
  // The chat that New chat starts is shown as soon as it is there, with what its start waits for.
  useEffect(() => {
    const { current } = opening;
    if (current === null) return;
    const elsewhere = !samePlace(current.from, place);
    const started = elsewhere ? null : startedChat(chats, current.before);
    if (elsewhere || started !== null) opening.current = null;
    if (started !== null) navigate(chatPagePath(project, started));
  });
  const isBusy = (action: ChatAction, of: string | null = place.chat) =>
    busy.has(busyKey(action, of));

  /** New chat or Reopen: at once, or after the question when another chat is open. */
  const start = (request: ChatRequest) => {
    const first = startQuestion(request, chats, place);
    if (first === null) void perform([request]);
    else setQuestion(first);
  };
  const answer = (given: ChatQuestion, requests: readonly ChatRequest[]) => {
    setQuestion(null);
    const now = latest.current;
    if (now !== null && questionStands(given, now.chats, now.place)) void perform(requests);
  };

  const text = typed[chat?.id ?? newKey] ?? "";
  const setText = (of: string, next: (now: string) => string) =>
    setTyped((all) => ({ ...all, [of]: next(all[of] ?? "") }));
  // What is typed for the project's next chat goes to the chat shown, but for a message on its way.
  const shownId = chat?.id;
  const sent = inFlight[newKey] ?? "";
  const over = leftToSend(typed[newKey] ?? "", sent);
  useLayoutEffect(() => {
    if (shownId === undefined || over === "") return;
    setTyped((all) => {
      const { next, chat } = carriedOver(all[newKey] ?? "", all[shownId] ?? "", sent);
      return { ...all, [newKey]: next, [shownId]: chat };
    });
  }, [shownId, over, sent, newKey]);
  const sendText = () => {
    if (chat === undefined || text.trim() === "" || messageProblem(text) !== null) return;
    const { id: to } = chat;
    if (sending.current.has(busyKey("send", to))) return;
    const answered = () => setInFlight(({ [to]: _, ...rest }) => rest);
    setInFlight((all) => ({ ...all, [to]: text }));
    void perform(
      [sendRequest(chat, text)],
      () => {
        answered();
        setText(to, (now) => leftToSend(now, text));
      },
      answered,
    );
  };

  /** New chat, with the first message when one is typed for it: it stays typed until the chat is open. */
  const startNew = () => {
    const first = chat === undefined ? text : "";
    if (messageProblem(first) !== null) return;
    start(newChatRequest(project, first));
  };

  // Text typed for a chat that is gone has nowhere to go, and text whose Send is out is on its way.
  const unsent = [newKey, ...chats.map((c) => c.id)].some(
    (key) => leftToSend(typed[key] ?? "", inFlight[key] ?? "").trim() !== "",
  );
  const leaving = useLeaveGuard(unsent, (target) => {
    const route = parseRoute(target.pathname, target.search);
    return route.page === "chat" && route.project === project;
  });
  useCrumbFacts(project, null, id !== null && chat !== undefined ? chat : null);
  useVisualViewportHeight();

  const offered = chat === undefined ? [] : chatActions(chat);
  const status = chat === undefined ? null : chatStatus(chat, now);
  const starting = isBusy("new", null);
  const failure = list.error ?? (shown === undefined ? null : talk.error);
  return (
    <div class="chat-page" data-testid="chat">
      <div class="chat-list">
        <div class="section-head">
          <h1>Chat</h1>
          <button
            type="button"
            // Until the chats are read, the page can't know that one is open and ask first.
            disabled={starting || listed === null}
            onClick={startNew}
          >
            {starting ? "Opening…" : CHAT_ACTION_LABELS.new}
          </button>
        </div>
        {chats.length > 0 && (
          <ul aria-label="Chats">
            {chats.map((c) => {
              const line = chatLine(c);
              return (
                <li key={line.id}>
                  <a
                    href={chatPagePath(project, line.id)}
                    aria-current={line.id === place.chat ? "true" : undefined}
                  >
                    <span class="chat-title">{line.title}</span>
                    <span class={`chat-state ${line.state}`}>{line.state}</span>
                  </a>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <section class="chat-shown" aria-label={chat?.title ?? "Chat"}>
        {failure && (
          <p role="alert" class="problem">
            {failure.message}
          </p>
        )}
        {listed === null && !failure && <p class="muted">Loading…</p>}
        {listed !== null && chat === undefined && (
          <p class="muted" data-testid="chat-none">
            {id !== null
              ? "There is no such chat in this project: it was deleted, or never was."
              : "No chats yet. Ask an agent about this project's tickets, or have it propose new ones."}
          </p>
        )}
        {chat !== undefined && (
          <div class="chat-head">
            {renaming !== null && renaming.id === chat.id ? (
              <Rename
                chat={renaming}
                busy={isBusy("rename")}
                close={() => setRenaming(null)}
                rename={(request) => void perform([request], () => setRenaming(null))}
              />
            ) : (
              <>
                <h2>{chat.title}</h2>
                <div class="chat-actions">
                  {offered.includes("rename") && (
                    <button type="button" onClick={() => setRenaming(chat)}>
                      {CHAT_ACTION_LABELS.rename}
                    </button>
                  )}
                  {offered.includes("end") && (
                    <button
                      type="button"
                      disabled={isBusy("end")}
                      onClick={() => setQuestion(endQuestion(chat))}
                    >
                      {CHAT_ACTION_LABELS.end}
                    </button>
                  )}
                  {offered.includes("delete") && (
                    <button
                      type="button"
                      disabled={isBusy("delete")}
                      onClick={() => setQuestion(deleteQuestion(chat))}
                    >
                      {CHAT_ACTION_LABELS.delete}
                    </button>
                  )}
                </div>
              </>
            )}
          </div>
        )}
        {chat !== undefined && (
          <Messages
            key={chat.id}
            entries={chatEntries(talk.data?.messages ?? [], chat)}
            loading={talk.data === null && chat.problem === undefined && !talk.error}
            now={now}
          />
        )}
        {status !== null && (
          <p class={`chat-status ${status.tone}`} role="status" data-testid="chat-status">
            {status.text}{" "}
            {status.agent !== null && <a href={agentPath(status.agent)}>Go to agent</a>}
          </p>
        )}
        {outcome !== null && showsOutcome(outcome, place) && (
          <p
            role={outcome.error ? "alert" : "status"}
            class={outcome.error ? "problem" : "note"}
            data-testid="chat-outcome"
          >
            {outcome.text}
          </p>
        )}
        {asked !== null && (
          <div class="chat-question">
            <Confirm
              key={asked.text}
              label={asked.act}
              question={asked}
              keep={() => setQuestion(null)}
              act={() => answer(asked, asked.requests)}
              more={asked.others?.map(({ act, requests }) => ({
                label: act,
                choose: () => answer(asked, requests),
              }))}
              other={
                asked.go && {
                  label: asked.go.label,
                  choose: () => {
                    setQuestion(null);
                    navigate(chatPagePath(project, asked.go?.chat));
                  },
                }
              }
            />
          </div>
        )}
        {leaving.asking && <LeaveConfirm leaving={leaving} edits="sending your message" />}
        {chat !== undefined && offered.includes("send") && (
          <Composer
            // The same field as the first chat's, so typing goes on in it when that chat opens.
            key="message"
            text={text}
            busy={isBusy("send")}
            onText={(next) => setText(chat.id, () => next)}
            onSend={sendText}
          />
        )}
        {listed !== null && chat === undefined && id === null && (
          <Composer
            key="message"
            text={text}
            busy={starting}
            onText={(next) => setText(newKey, () => next)}
            onSend={() => {
              if (text.trim() !== "") startNew();
            }}
          />
        )}
        {chat !== undefined && offered.includes("reopen") && (
          <div class="chat-reopen">
            {text.trim() !== "" && <p class="muted">{CHAT_KEPT}</p>}
            <button
              type="button"
              class="primary"
              disabled={isBusy("reopen")}
              onClick={() => start(reopenRequest(chat))}
            >
              {isBusy("reopen") ? "Reopening…" : CHAT_ACTION_LABELS.reopen}
            </button>
          </div>
        )}
      </section>
    </div>
  );
}

function busyKey(action: ChatAction, chat: string | null): string {
  return `${action}:${chat ?? ""}`;
}

/**
 * The shown chat's messages, read after the last one the page has. An answer
 * goes into its own chat's messages, however late it comes.
 */
function useTalk(shown: ChatView | undefined, revision: number, onSessionEnded: () => void) {
  const held = useRef<ChatTalk | null>(null);
  // One whose file is invalid can't be read (§9.3).
  const wanted = shown === undefined || shown.problem !== undefined ? null : shown;
  const load = async (): Promise<ChatTalk> => {
    const { project, id } = wanted as ChatView;
    let talk = held.current?.id === id ? held.current : newTalk(project, id);
    let after = lastSeq(talk);
    for (;;) {
      const read = mergeTalk(talk, await api<ChatDetail>(talkPath(id, after)), after);
      talk = read.talk;
      if (!read.reread) break;
      after = 0;
    }
    held.current = talk;
    return talk;
  };
  return useResource<ChatTalk>(
    wanted === null ? null : chatPath(wanted.id),
    revision,
    onSessionEnded,
    load,
  );
}

/** The messages, oldest first. They follow new ones while the end is in sight. */
function Messages({
  entries,
  loading,
  now,
}: {
  entries: readonly ChatEntry[];
  loading: boolean;
  now: Date;
}) {
  const box = useRef<HTMLDivElement>(null);
  const follows = useRef(true);
  const top = useRef(0);
  const toEnd = useCallback(() => {
    const element = box.current;
    if (element !== null && follows.current) element.scrollTop = element.scrollHeight;
  }, []);
  const last = entries.at(-1);
  // Your own message shows, wherever you were reading.
  const own = last?.from === "person" ? last.seq : 0;
  const seen = useRef(0);
  useLayoutEffect(() => {
    if (own > seen.current) follows.current = true;
    seen.current = Math.max(seen.current, last?.seq ?? 0);
    toEnd();
  }, [own, last?.seq, toEnd]);
  // The box gets shorter when a phone's keyboard opens.
  useEffect(() => {
    if (box.current === null) return;
    const observer = new ResizeObserver(toEnd);
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [toEnd]);
  return (
    <div
      class="chat-messages"
      role="log"
      aria-label="Messages"
      // biome-ignore lint/a11y/noNoninteractiveTabindex: a scrolling region is reached by keyboard
      tabIndex={0}
      ref={box}
      onScroll={({ currentTarget: b }) => {
        // Only scrolling up stops following: the end also goes out of sight when the box shrinks.
        if (b.scrollHeight - b.scrollTop - b.clientHeight < FOLLOW_PX) follows.current = true;
        else if (b.scrollTop < top.current) follows.current = false;
        top.current = b.scrollTop;
      }}
    >
      {loading && <p class="muted">Loading…</p>}
      {!loading && entries.length === 0 && <p class="muted">No messages yet.</p>}
      {entries.map((entry) => (
        <Message key={entry.seq} entry={entry} now={now} />
      ))}
    </div>
  );
}

function Message({ entry, now }: { entry: ChatEntry; now: Date }) {
  const { link } = entry;
  return (
    <article class={`chat-message from-${entry.from}`} data-seq={entry.seq}>
      <header>
        <strong>{entry.name}</strong> <time dateTime={entry.at}>{resetText(entry.at, now)}</time>
        {entry.waits && <span class="chat-waits">{CHAT_WAITS}</span>}
      </header>
      {entry.markdown ? <Markdown source={entry.text} /> : <p class="chat-text">{entry.text}</p>}
      {link !== null && (
        <a href={"draft" in link ? draftPath(link.draft) : agentPath(link.run)}>{link.label}</a>
      )}
    </article>
  );
}

/** The input: Send, or ⌘Enter / Ctrl+Enter. */
function Composer({
  text,
  busy,
  onText,
  onSend,
}: {
  text: string;
  busy: boolean;
  onText: (text: string) => void;
  onSend: () => void;
}) {
  const problem = messageProblem(text);
  return (
    <form
      class="chat-composer"
      onSubmit={(event) => {
        event.preventDefault();
        onSend();
      }}
    >
      <textarea
        aria-label="Message"
        placeholder="Ask about this project's tickets"
        rows={3}
        value={text}
        onInput={(event) => onText(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" || !(event.metaKey || event.ctrlKey)) return;
          event.preventDefault();
          onSend();
        }}
      />
      <button
        type="submit"
        class="primary"
        title="Send (⌘Enter)"
        disabled={busy || text.trim() === "" || problem !== null}
      >
        {busy ? "Sending…" : CHAT_ACTION_LABELS.send}
      </button>
      {problem && (
        <p role="alert" class="problem">
          {problem}
        </p>
      )}
    </form>
  );
}

function Rename({
  chat,
  busy,
  close,
  rename,
}: {
  /** The chat as it was when Rename was chosen. */
  chat: ChatSubject;
  busy: boolean;
  close: () => void;
  rename: (request: ChatRequest) => void;
}) {
  const [title, setTitle] = useState(chat.title);
  const field = useRef<HTMLInputElement>(null);
  useEffect(() => field.current?.select(), []);
  const problem = titleProblem(title);
  return (
    <form
      class="chat-rename"
      onSubmit={(event) => {
        event.preventDefault();
        if (problem === null) rename(renameRequest(chat, title));
      }}
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        close();
      }}
    >
      <input
        type="text"
        aria-label="Chat title"
        aria-describedby="chat-title-problem"
        value={title}
        ref={field}
        onInput={(event) => setTitle(event.currentTarget.value)}
      />
      <button type="submit" class="primary" disabled={busy || problem !== null}>
        {busy ? "Saving…" : "Save"}
      </button>
      <button type="button" onClick={close}>
        Cancel
      </button>
      <span id="chat-title-problem" class="muted">
        {problem ?? `At most ${CHAT_TITLE_MAX} characters`}
      </span>
    </form>
  );
}

/** End chat for a chat that waits for an account, in the `accounts_exhausted` item (§3.1, §9.3). */
export function EndWaitingChat({
  chat,
  onMessage,
  reload,
  onSessionEnded,
}: {
  chat: ChatSubject;
  onMessage: (message: RunActionMessage) => void;
  reload: () => void | Promise<void>;
  onSessionEnded: () => void;
}) {
  const [question, setQuestion] = useState<ChatQuestion | null>(null);
  const [busy, setBusy] = useState(false);
  const act = async (requests: readonly ChatRequest[]) => {
    setQuestion(null);
    setBusy(true);
    for (const request of requests) {
      try {
        await send(request.method, request.path, request.body);
        const done = chatDone(request);
        if (done !== null) onMessage(done);
      } catch (error) {
        if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
        onMessage(chatFailed(request, error, new Date()));
      }
    }
    setBusy(false);
    await reload();
  };
  return (
    <div class="run-actions">
      {question === null ? (
        <button type="button" disabled={busy} onClick={() => setQuestion(endQuestion(chat))}>
          {busy ? "Ending…" : CHAT_ACTION_LABELS.end}
        </button>
      ) : (
        <Confirm
          label={question.act}
          question={question}
          keep={() => setQuestion(null)}
          act={() => act(question.requests)}
        />
      )}
    </div>
  );
}
