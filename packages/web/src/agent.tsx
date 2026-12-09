/**
 * The agent page (§3.4, §7.10): the run's terminal through the attach
 * WebSocket, full screen. The history comes first, then the live stream; what
 * is typed goes to the agent, and the terminal follows the size of its box.
 * On phones a key bar adds the keys their keyboards lack. Leaving the page
 * detaches; the agent keeps running.
 */
import type { AttachReady } from "@herdr-board/core";
import { ticketPath as ticketApiPath } from "@herdr-board/core/ticket-dialog";
import { useEffect, useRef, useState } from "preact/hooks";
import { type AttachClient, type AttachEnd, type AttachState, browserAttach } from "./attach.ts";
import { useCrumbFacts } from "./breadcrumb.tsx";
import { BAR_KEYS, barPress, withCtrl } from "./keys.ts";
import { useResource } from "./resource.ts";
import type { TerminalView } from "./terminal.ts";

export interface AgentPageProps {
  run: string;
  /**
   * The change feed said hello (or its first connection failed): the page
   * may load. Its ticket's project never changes, so it loads it only once.
   */
  feedReady: boolean;
  /** The engine closed the socket for an ended session. */
  onSessionEnded: () => void;
}

/** What the page says when there is nothing (more) to attach to. */
export const END_MESSAGES: Record<AttachEnd, string> = {
  ended: "The agent's terminal ended.",
  "unknown-run": "There is no such run.",
  "no-terminal": "This run has no live terminal: it hasn't started yet, or it has finished.",
  unavailable: "The engine can't reach this run's terminal right now.",
  "signed-out": "The session ended.",
};

export function AgentPage({ run, feedReady, onSessionEnded }: AgentPageProps) {
  const box = useRef<HTMLDivElement>(null);
  const view = useRef<TerminalView | null>(null);
  const client = useRef<AttachClient | null>(null);
  const [state, setState] = useState<AttachState>({ status: "connecting" });
  const [info, setInfo] = useState<AttachReady | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [ctrl, setCtrl] = useState(false);
  const ctrlArmed = useRef(false);
  ctrlArmed.current = ctrl;
  const sessionEnded = useRef(onSessionEnded);
  sessionEnded.current = onSessionEnded;

  useEffect(() => {
    const element = box.current;
    if (!element) return;
    let disposed = false;
    const cleanups: (() => void)[] = [];
    setState({ status: "connecting" });
    setInfo(null);
    setProblem(null);
    import("./terminal.ts")
      .then(({ openTerminal }) => {
        if (disposed) return;
        const terminal = openTerminal(element);
        view.current = terminal;
        const attach = browserAttach(
          run,
          {
            onState: (next) => {
              setState(next);
              if (next.status === "closed" && next.end === "signed-out") sessionEnded.current();
            },
            // The client writes a full reset ahead of the history (attach.ts).
            onAttached: (ready) => setInfo(ready),
            onOutput: (data) => terminal.write(data),
          },
          { cols: terminal.cols, rows: terminal.rows },
        );
        client.current = attach;
        terminal.onData((data) => {
          if (ctrlArmed.current) {
            setCtrl(false);
            ctrlArmed.current = false;
            attach.send(withCtrl(data));
          } else {
            attach.send(data);
          }
        });
        terminal.onResize(({ cols, rows }) => attach.resize(cols, rows));
        const observer = new ResizeObserver(() => terminal.fit());
        observer.observe(element);
        const online = () => attach.retry();
        const offline = () => attach.wentOffline();
        window.addEventListener("online", online);
        window.addEventListener("offline", offline);
        cleanups.push(() => {
          window.removeEventListener("online", online);
          window.removeEventListener("offline", offline);
          observer.disconnect();
          attach.stop();
          terminal.dispose();
          client.current = null;
          view.current = null;
        });
        attach.start();
        terminal.focus();
      })
      .catch(() => {
        if (!disposed) setProblem("The terminal view couldn't be loaded. Reload the page.");
      });
    return () => {
      disposed = true;
      for (const cleanup of cleanups) cleanup();
    };
  }, [run]);

  useVisualViewportHeight();

  // The breadcrumb: the run's ticket, once attached, and that ticket's project.
  const ticket = info?.ticket ?? null;
  const detail = useResource<{ project: string }>(
    ticket === null ? null : ticketApiPath(ticket),
    // Revision 0 waits for the feed's hello (resource.ts); 1 loads once.
    feedReady ? 1 : 0,
    onSessionEnded,
  );
  useCrumbFacts(detail.data?.project, ticket);

  const press = (key: (typeof BAR_KEYS)[number]["key"]) => {
    const terminal = view.current;
    const pressed = barPress(key, {
      applicationCursor: terminal?.applicationCursor ?? false,
      ctrl,
    });
    client.current?.send(pressed.data);
    setCtrl(pressed.ctrl);
  };

  return (
    <main class="agent" data-testid="agent">
      <div class="agent-head">
        <h1>Agent</h1>
        <span class="agent-status" role="status" data-testid="agent-status">
          {problem ?? statusText(state)}
        </span>
        {(state.status === "reconnecting" ||
          (state.status === "closed" && state.end !== "signed-out")) && (
          <button
            type="button"
            class="agent-button agent-retry"
            onClick={() => client.current?.retry()}
          >
            {state.status === "closed" ? "Attach again" : "Retry now"}
          </button>
        )}
      </div>
      <div class="agent-screen" ref={box} data-testid="agent-terminal" />
      <div class="agent-keys" role="toolbar" aria-label="Terminal keys" data-testid="agent-keys">
        {BAR_KEYS.slice(0, 2).map((k) => (
          <KeyButton key={k.key} label={k.label} name={k.name} onPress={() => press(k.key)} />
        ))}
        <KeyButton
          label="Ctrl"
          name="Ctrl"
          pressed={ctrl}
          onPress={() => {
            setCtrl((armed) => !armed);
          }}
        />
        {BAR_KEYS.slice(2).map((k) => (
          <KeyButton key={k.key} label={k.label} name={k.name} onPress={() => press(k.key)} />
        ))}
      </div>
    </main>
  );
}

/**
 * A key bar button. It never takes the focus, so the phone's keyboard stays
 * open and what is typed next still goes to the terminal.
 */
function KeyButton({
  label,
  name,
  pressed,
  onPress,
}: {
  label: string;
  name: string;
  pressed?: boolean;
  onPress: () => void;
}) {
  return (
    <button
      type="button"
      class="agent-button agent-key"
      aria-label={name}
      aria-pressed={pressed}
      tabIndex={-1}
      onPointerDown={(event) => event.preventDefault()}
      onMouseDown={(event) => event.preventDefault()}
      onClick={onPress}
    >
      {label}
    </button>
  );
}

export function statusText(state: AttachState): string {
  switch (state.status) {
    case "connecting":
      return "Attaching…";
    case "attached":
      return `Attached to ${state.info.terminal}.`;
    case "reconnecting":
      return "Connection lost. Attaching again…";
    case "offline":
      return "No connection. The terminal attaches again when it is back.";
    case "closed":
      return END_MESSAGES[state.end];
  }
}

/**
 * On phones the keyboard covers part of the page without making it shorter:
 * the page takes the visible height instead (`--viewport-height`).
 */
function useVisualViewportHeight(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const root = document.documentElement;
    const update = () => root.style.setProperty("--viewport-height", `${viewport.height}px`);
    update();
    viewport.addEventListener("resize", update);
    return () => {
      viewport.removeEventListener("resize", update);
      root.style.removeProperty("--viewport-height");
    };
  }, []);
}
