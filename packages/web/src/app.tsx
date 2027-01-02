/**
 * The web board's shell (§3.4): the sign-in page until the browser has a
 * session (§13.2), then the pages. Signed in, it follows the change feed
 * (`/v1/events/ws`) for every page, keeps the pulse and the inbox loaded,
 * says when the connection drops, and announces new inbox items with an
 * in-page toast, the tab title's count and, over HTTPS, the browser's
 * notifications.
 */
import type { Pulse } from "@herdr-board/core";
import type { ComponentChildren } from "preact";
import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import { AgentPage } from "./agent.tsx";
import { ApiFailure, api } from "./api.ts";
import { BoardPage } from "./board-page.tsx";
import { Boundary } from "./boundary.tsx";
import { Breadcrumb, CrumbFactsContext } from "./breadcrumb.tsx";
import { ChatPage } from "./chat.tsx";
import {
  addFacts,
  BASE_TITLE,
  type CrumbFacts,
  crumbsFor,
  crumbTitle,
  factsKey,
  switchTo,
} from "./crumbs.ts";
import { DraftPage } from "./draft.tsx";
import { browserFeed, type FeedState } from "./feed.ts";
import { Home } from "./home.tsx";
import { type InboxEntry, NewItems, type Notice, noticeFor, titleWithCount } from "./inbox.ts";
import { leaveTo } from "./leave.tsx";
import { NewProjectPage } from "./new-project.tsx";
import { NewTicketPage } from "./new-ticket.tsx";
import { showBrowserNotification } from "./notify.ts";
import { ProjectSettingsPage } from "./project-settings.tsx";
import { parseRoute, type Route, SETTINGS_PATH } from "./routes.ts";
import { SchedulesPage } from "./schedules.tsx";
import { checkSession, type SessionState, signIn, signOut } from "./session.ts";
import { SettingsPage } from "./settings-page.tsx";
import { TicketPage } from "./ticket.tsx";
import { browserVersionWatch, STUCK_MESSAGE } from "./version.ts";
import { WorkflowPage } from "./workflow-page.tsx";

/** The tab title without the count, on Home. */
export const TITLE = BASE_TITLE;

/** How long a toast stays (ms). */
const TOAST_MS = 8_000;
/** The most toasts shown at once; older ones make way. */
const MAX_TOASTS = 3;
/** How often ages are redrawn (ms). */
const CLOCK_MS = 30_000;

export function App() {
  const [state, setState] = useState<SessionState | "checking">("checking");
  useEffect(() => {
    checkSession().then(setState);
  }, []);
  const recheck = useCallback(async () => {
    const next = await checkSession();
    setState(next);
    return next;
  }, []);
  const signedIn = state === "signed-in";
  // Signing out leaves the page, so a page with unsaved edits asks first.
  // Settles when signed out, or at once when the page holds it to ask.
  const endSession = useCallback((): Promise<void> => {
    let done = Promise.resolve();
    leaveTo(new URL("/", window.location.href), () => {
      done = signOut()
        .catch(() => {})
        .then(() => recheck())
        .then(() => {});
    });
    return done;
  }, [recheck]);
  return (
    <div class="shell">
      <header class="bar">
        <a class="brand" href="/">
          Herdr Board
        </a>
        {signedIn && (
          <nav class="bar-links">
            <a href={SETTINGS_PATH}>Settings</a>
            <button type="button" class="sign-out" onClick={endSession}>
              Sign out
            </button>
          </nav>
        )}
      </header>
      {state === "checking" && (
        <Page>
          <p>Connecting to the engine…</p>
        </Page>
      )}
      {state === "signed-out" && (
        <Page>
          <SignIn onSignedIn={() => setState("signed-in")} />
        </Page>
      )}
      {typeof state === "object" && (
        <Page>
          <p role="alert" class="problem">
            {state.error}
          </p>
          <button type="button" onClick={recheck}>
            Try again
          </button>
        </Page>
      )}
      {signedIn && <Board onSessionEnded={recheck} signOut={endSession} />}
    </div>
  );
}

function Page({ children }: { children: ComponentChildren }) {
  return (
    <main class="page" data-testid="page">
      {children}
    </main>
  );
}

/** Where an entry of the board's own sits in the tab's history, kept in its `history.state`. */
function entryIndex(state: unknown): number | null {
  const at = (state as { boardEntry?: unknown } | null)?.boardEntry;
  return typeof at === "number" && Number.isInteger(at) ? at : null;
}

/** The index of the entry the board opened on, giving it one if it has none. */
function firstEntry(): number {
  const at = entryIndex(window.history.state);
  if (at !== null) return at;
  window.history.replaceState({ boardEntry: 0 }, "");
  return 0;
}

/** Follows the address bar: links within the board change the page without a reload. */
function useRoute(): [Route, (href: string, options?: { replace?: boolean }) => void] {
  const read = () => parseRoute(window.location.pathname, window.location.search);
  const [route, setRoute] = useState<Route>(read);
  // Where the page shown sits in the history (`entryIndex`).
  const [first] = useState(firstEntry);
  const shown = useRef(first);
  // The page's own address, for Back or Forward to an entry without an index.
  const here = useRef(window.location.href);
  // The entry a held Back or Forward is made again to, once the person
  // chose to leave. Entries are told apart by their index, not by the order
  // of the `popstate`s, so a quick second Back can't put them out of step.
  const following = useRef<number | null>(null);
  const navigate = useCallback((href: string, { replace = false } = {}) => {
    const url = new URL(href, window.location.href);
    if (url.origin !== window.location.origin) {
      window.location.assign(url.href);
      return;
    }
    // A page with unsaved edits asks first (`leave.tsx`).
    leaveTo(url, () => {
      if (url.pathname + url.search !== window.location.pathname + window.location.search) {
        const to = url.pathname + url.search + url.hash;
        if (replace) window.history.replaceState(window.history.state, "", to);
        else {
          shown.current += 1;
          window.history.pushState({ boardEntry: shown.current }, "", to);
        }
      }
      setRoute(parseRoute(url.pathname, url.search));
      if (!replace) window.scrollTo(0, 0);
    });
  }, []);
  useEffect(() => {
    here.current = window.location.href;
  }, [route]);
  useEffect(() => {
    const onPop = (event: PopStateEvent) => {
      const target = new URL(window.location.href);
      const at = entryIndex(event.state);
      const follow = () => {
        if (at !== null) shown.current = at;
        setRoute(parseRoute(target.pathname, target.search));
      };
      // The page's own entry (a held move undone), or the move made again.
      if (at !== null && (at === shown.current || at === following.current)) {
        if (at === following.current) following.current = null;
        follow();
        return;
      }
      if (at === null) {
        // An entry the board didn't make: how far it is isn't known, so a
        // held move puts the page's address back as a new entry.
        let later = false;
        const held = leaveTo(target, () => {
          if (later) {
            window.history.pushState(null, "", target.pathname + target.search + target.hash);
          }
          follow();
        });
        if (held) {
          later = true;
          shown.current += 1;
          window.history.pushState({ boardEntry: shown.current }, "", here.current);
        }
        return;
      }
      // Back or Forward already moved through the history. A page that
      // holds the move asks with the history moved back the same distance
      // (`history.go`), so no entry is added and the forward ones stay;
      // Leave makes the same move again.
      const distance = at - shown.current;
      let later = false;
      const held = leaveTo(target, () => {
        if (!later) {
          follow();
          return;
        }
        following.current = at;
        window.history.go(distance);
      });
      if (held) {
        later = true;
        window.history.go(-distance);
      }
    };
    const onClick = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = (event.target as Element | null)?.closest?.("a[href]");
      if (!(link instanceof HTMLAnchorElement) || link.target || link.hasAttribute("download")) {
        return;
      }
      if (link.origin !== window.location.origin) return;
      event.preventDefault();
      navigate(link.href);
    };
    window.addEventListener("popstate", onPop);
    document.addEventListener("click", onClick);
    return () => {
      window.removeEventListener("popstate", onPop);
      document.removeEventListener("click", onClick);
    };
  }, [navigate]);
  return [route, navigate];
}

/**
 * The change feed, as its state and a counter that goes up with every
 * change. It is 0 until the feed's hello (or its first connection failed):
 * pages load nothing before, so each loads its data once (feed.ts).
 */
function useFeed(): {
  feed: FeedState;
  revision: number;
  retry: () => void;
  restart: () => void;
  /** Reloading didn't bring a page the engine takes (§4.6). */
  stuck: boolean;
} {
  const [feed, setFeed] = useState<FeedState>({ status: "connecting", retryAt: null });
  const [stuck, setStuck] = useState(false);
  const [revision, setRevision] = useState(0);
  const live = useRef<ReturnType<typeof browserFeed> | null>(null);
  useEffect(() => {
    // A page left open across an engine update reloads itself (§4.6).
    const version = browserVersionWatch(() => setStuck(true));
    const client = browserFeed({
      onChange: () => setRevision((r) => r + 1),
      onState: setFeed,
      onConnected: () => void version.connected(),
      onContractMismatch: () => version.mismatch(),
    });
    live.current = client;
    client.start();
    const online = () => client.retry();
    const offline = () => client.wentOffline();
    const visible = () => {
      if (document.visibilityState === "visible") client.retry();
    };
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", visible);
      client.stop();
      live.current = null;
    };
  }, []);
  const retry = useCallback(() => live.current?.retry(), []);
  const restart = useCallback(() => live.current?.restart(), []);
  return { feed, revision, retry, restart, stuck };
}

/** A clock for ages and next runs. */
function useNow(): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(new Date()), CLOCK_MS);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

interface Overview {
  pulse: Pulse | null;
  inbox: InboxEntry[] | null;
  error: string | null;
}

/** The pulse and the whole inbox, `signed-out`, or why they couldn't be loaded. */
async function fetchOverview(): Promise<
  { pulse: Pulse; inbox: InboxEntry[] } | "signed-out" | string
> {
  try {
    const [pulse, inbox] = await Promise.all([
      api<Pulse>("/v1/pulse"),
      api<{ items: InboxEntry[] }>("/v1/inbox"),
    ]);
    return { pulse, inbox: inbox.items };
  } catch (error) {
    if (error instanceof ApiFailure && error.signedOut) return "signed-out";
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * The pulse and the whole inbox, loaded at the start and again whenever
 * `revision` changes. Loads never overlap: a change during a load starts one
 * more after it. Calls `onItems` with each loaded inbox.
 */
function useOverview(
  revision: number,
  onItems: (items: InboxEntry[]) => void,
  onSessionEnded: () => void,
): Overview & { reload: () => void } {
  const [overview, setOverview] = useState<Overview>({ pulse: null, inbox: null, error: null });
  const loading = useRef(false);
  const again = useRef(false);
  const mounted = useRef(true);
  const callbacks = useRef({ onItems, onSessionEnded });
  callbacks.current = { onItems, onSessionEnded };
  const load = useCallback(async () => {
    if (loading.current) {
      again.current = true;
      return;
    }
    loading.current = true;
    try {
      do {
        again.current = false;
        const result = await fetchOverview();
        if (!mounted.current) return;
        if (result === "signed-out") {
          callbacks.current.onSessionEnded();
          return;
        }
        if (typeof result === "string") {
          setOverview((current) => ({ ...current, error: result }));
        } else {
          setOverview({ ...result, error: null });
          callbacks.current.onItems(result.inbox);
        }
      } while (again.current);
    } finally {
      loading.current = false;
    }
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Reload on every change the feed reports; the first load waits for its hello.
  useEffect(() => {
    if (revision > 0) load();
  }, [revision, load]);
  return { ...overview, reload: load };
}

/** The signed-in board: the connection bar, the page, and the toasts. */
function Board({
  onSessionEnded,
  signOut,
}: {
  onSessionEnded: () => Promise<SessionState>;
  signOut: () => Promise<void>;
}) {
  const [route, navigate] = useRoute();
  const { feed, revision, retry, restart, stuck } = useFeed();
  const now = useNow();
  const [toasts, setToasts] = useState<Notice[]>([]);
  const newItems = useRef(new NewItems());

  const closeToast = useCallback((id: string) => {
    setToasts((current) => current.filter((toast) => toast.id !== id));
  }, []);
  /** Shows a toast for a moment. */
  const toast = useCallback(
    (notice: Notice) => {
      setToasts((current) => [...current, notice].slice(-MAX_TOASTS));
      window.setTimeout(() => closeToast(notice.id), TOAST_MS);
    },
    [closeToast],
  );
  const announce = useCallback(
    (items: InboxEntry[]) => {
      const fresh = newItems.current.update(items).map(noticeFor);
      if (fresh.length === 0) return;
      setToasts((current) => [...current, ...fresh].slice(-MAX_TOASTS));
      for (const notice of fresh) {
        showBrowserNotification(notice, navigate);
        window.setTimeout(() => closeToast(notice.id), TOAST_MS);
      }
    },
    [navigate, closeToast],
  );
  const overview = useOverview(revision, announce, onSessionEnded);

  // The feed was closed for an ended session: ask the engine. Signed out,
  // the shell shows the sign-in page; still signed in, the feed starts over.
  useEffect(() => {
    if (feed.status !== "ended") return;
    onSessionEnded().then((state) => {
      if (state === "signed-in") restart();
    });
  }, [feed.status, onSessionEnded, restart]);

  // The breadcrumb, from the address and what the page has loaded (§3.4).
  // Pages report facts by the page they belong to (`factsKey`), so one that
  // left can't change or clear what the page shown has reported.
  const [facts, setFacts] = useState<ReadonlyMap<string, CrumbFacts>>(new Map());
  const page = factsKey(route);
  const report = useCallback(
    (reported: CrumbFacts) => {
      if (page === null) return;
      setFacts((known) => new Map(known).set(page, addFacts(known.get(page) ?? {}, reported)));
    },
    [page],
  );
  const projects = overview.pulse?.rows.map((row) => row.project) ?? null;
  const crumbs = crumbsFor(route, (page === null ? undefined : facts.get(page)) ?? {});
  const title = crumbTitle(crumbs);
  const count = overview.pulse?.inbox ?? null;
  useEffect(() => {
    document.title = titleWithCount(title, count);
  }, [title, count]);
  useEffect(
    () => () => {
      document.title = TITLE;
    },
    [],
  );

  return (
    <CrumbFactsContext.Provider value={report}>
      <Breadcrumb
        crumbs={crumbs}
        projects={projects}
        switchTo={(slug) => switchTo(route, slug)}
        navigate={navigate}
      />
      <ConnectionBar feed={feed} retry={retry} stuck={stuck} />
      {/* A page that fails to draw says so; the bar, toasts and other pages stay. */}
      <Boundary reset={route} fallback={() => <PageFailed />}>
        {route.page === "agent" ? (
          // Full screen: the terminal takes the whole page, outside `Page`.
          <AgentPage key={route.run} run={route.run} onSessionEnded={onSessionEnded} />
        ) : (
          <Page>
            {route.page === "home" ? (
              <Home
                pulse={overview.pulse}
                inbox={overview.inbox}
                error={overview.error}
                project={route.project}
                now={now}
                revision={revision}
                reload={overview.reload}
                onSessionEnded={onSessionEnded}
              />
            ) : route.page === "board" ? (
              <BoardPage
                project={route.project}
                revision={revision}
                now={now}
                toast={toast}
                onSessionEnded={onSessionEnded}
              />
            ) : route.page === "workflow" ? (
              <WorkflowPage
                project={route.project}
                revision={revision}
                onSessionEnded={onSessionEnded}
              />
            ) : route.page === "project-settings" ? (
              <ProjectSettingsPage
                key={route.project}
                project={route.project}
                revision={revision}
                onSessionEnded={onSessionEnded}
              />
            ) : route.page === "schedules" ? (
              <SchedulesPage
                key={route.project}
                project={route.project}
                id={route.id}
                revision={revision}
                navigate={navigate}
                onSessionEnded={onSessionEnded}
              />
            ) : route.page === "chat" ? (
              <ChatPage
                key={route.project}
                project={route.project}
                id={route.id}
                revision={revision}
                now={now}
                navigate={navigate}
                onSessionEnded={onSessionEnded}
              />
            ) : route.page === "new-ticket" ? (
              <NewTicketPage
                key={route.project}
                project={route.project}
                revision={revision}
                navigate={navigate}
                onSessionEnded={onSessionEnded}
              />
            ) : route.page === "new-project" ? (
              <NewProjectPage
                revision={revision}
                navigate={navigate}
                onSessionEnded={onSessionEnded}
              />
            ) : route.page === "settings" ? (
              <SettingsPage
                revision={revision}
                now={now}
                onSessionEnded={onSessionEnded}
                signOut={signOut}
              />
            ) : route.page === "ticket" ? (
              <TicketPage
                key={route.key}
                ticketKey={route.key}
                tab={route.tab}
                revision={revision}
                onSessionEnded={onSessionEnded}
              />
            ) : route.page === "draft" ? (
              <DraftPage
                key={route.id}
                id={route.id}
                revision={revision}
                onSessionEnded={onSessionEnded}
              />
            ) : (
              <NotHere />
            )}
          </Page>
        )}
      </Boundary>
      <Toasts toasts={toasts} open={navigate} close={closeToast} />
    </CrumbFactsContext.Provider>
  );
}

/** A page that threw while drawing. */
function PageFailed() {
  return (
    <Page>
      <p role="alert" class="problem" data-testid="page-failed">
        This page couldn't be shown. Other pages still work.
      </p>
      <button type="button" onClick={() => window.location.reload()}>
        Reload
      </button>
    </Page>
  );
}

/** A page this version of the web board doesn't have. */
function NotHere() {
  return (
    <>
      <h1>Not here yet</h1>
      <p>
        This page isn't part of the web board in this version. <a href="/">Go home</a>.
      </p>
    </>
  );
}

/** The thin bar that says the connection dropped (§3.4); nothing while live. */
function ConnectionBar({
  feed,
  retry,
  stuck,
}: {
  feed: FeedState;
  retry: () => void;
  stuck: boolean;
}) {
  if (stuck) {
    return (
      <div class="connection offline" role="alert" data-testid="connection">
        <span>{STUCK_MESSAGE}</span>
      </div>
    );
  }
  if (feed.status === "live" || feed.status === "ended" || feed.status === "connecting") {
    return null;
  }
  const offline = feed.status === "offline";
  return (
    <div class={`connection ${feed.status}`} role="status" data-testid="connection">
      <span>
        {offline
          ? "No connection. The page updates again when it is back."
          : "Connection lost. Reconnecting…"}
      </span>
      {!offline && (
        <button type="button" class="connection-retry" onClick={retry}>
          Retry now
        </button>
      )}
    </div>
  );
}

function Toasts({
  toasts,
  open,
  close,
}: {
  toasts: Notice[];
  open: (href: string) => void;
  close: (id: string) => void;
}) {
  return (
    <div class="toasts" aria-live="polite" data-testid="toasts">
      {toasts.map((toast) => (
        <div key={toast.id} class={`toast ${toast.level}`} role="status">
          <button
            type="button"
            class="toast-open"
            onClick={() => {
              close(toast.id);
              open(toast.href);
            }}
          >
            <strong>{toast.title}</strong>
            {toast.body && <span>{toast.body}</span>}
          </button>
          <button
            type="button"
            class="toast-close"
            aria-label="Close"
            onClick={() => close(toast.id)}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}

/** The sign-in page: asks for the human token once (§3.4). */
function SignIn({ onSignedIn }: { onSignedIn: () => void }) {
  const [token, setToken] = useState("");
  const [problem, setProblem] = useState<string | undefined>();
  const [busy, setBusy] = useState(false);
  return (
    <form
      class="sign-in"
      onSubmit={async (event) => {
        event.preventDefault();
        setBusy(true);
        const failed = await signIn(token.trim());
        setBusy(false);
        if (failed === undefined) onSignedIn();
        else setProblem(failed);
      }}
    >
      <h1>Sign in</h1>
      <p>
        Paste the human token. It is in <code>~/.config/herdr-board/token</code> on the machine the
        engine runs on. The browser keeps a session, not the token.
      </p>
      <label for="token">Human token</label>
      <input
        id="token"
        name="token"
        type="password"
        autocomplete="off"
        spellcheck={false}
        required
        value={token}
        onInput={(event) => setToken(event.currentTarget.value)}
      />
      {problem && (
        <p role="alert" class="problem">
          {problem}
        </p>
      )}
      <button type="submit" disabled={busy || token.trim() === ""}>
        Sign in
      </button>
    </form>
  );
}
