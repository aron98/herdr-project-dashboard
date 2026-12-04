/**
 * Leaving a page with unsaved edits (§3.1: "Esc with edits not yet accepted
 * asks before closing"). The board follows its own links with `pushState`
 * (`app.tsx`), so `beforeunload` never fires for them: the router asks the
 * page's guard first. A page with edits holds the link and asks on the page;
 * leaving goes on, staying keeps the edits. Reloads and other sites still
 * ask through the browser's own `beforeunload` prompt.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "preact/hooks";

/** What the router asks before it changes the page. */
export interface LeaveGuard {
  /** Whether going to `target` leaves the page, and with it the edits. */
  leaves(target: URL): boolean;
  /** Asks on the page; calls `go` if the person chooses to leave. */
  ask(go: () => void): void;
}

let current: LeaveGuard | null = null;

/** Installs the page's guard; the returned function removes it. */
export function setLeaveGuard(guard: LeaveGuard): () => void {
  current = guard;
  return () => {
    if (current === guard) current = null;
  };
}

/**
 * Goes to `target` with `go`, unless the page's guard holds it to ask
 * first. Returns whether it was held.
 */
export function leaveTo(target: URL, go: () => void): boolean {
  const guard = current;
  if (guard === null || !guard.leaves(target)) {
    go();
    return false;
  }
  guard.ask(go);
  return true;
}

/** A page's question, while it asks. */
export interface Leaving {
  /** Whether the page is asking. */
  asking: boolean;
  /** Leaves without the edits. */
  leave: () => void;
  /** Stays on the page with the edits. */
  stay: () => void;
}

/**
 * Guards the page while `active` (it has edits): links within the board to
 * an address where `stays` is false are held until the person answers, and
 * the browser asks before a reload or another site. `active` must be true
 * only while the page can show the question (`LeaveConfirm`): a guard on a
 * page that can't ask holds every link without a word.
 *
 * The guard is installed once, before the page is painted, and reads
 * `active` from a ref set during render: an effect would run only after the
 * next frame, and a Back or link that came right after an edit, before
 * that frame, would leave without asking.
 */
export function useLeaveGuard(active: boolean, stays: (target: URL) => boolean): Leaving {
  const [asking, setAsking] = useState(false);
  const pending = useRef<(() => void) | null>(null);
  const latest = useRef({ active, stays });
  latest.current = { active, stays };
  useLayoutEffect(() => {
    const remove = setLeaveGuard({
      leaves: (target) => latest.current.active && !latest.current.stays(target),
      ask: (go) => {
        pending.current = go;
        setAsking(true);
      },
    });
    const onUnload = (event: BeforeUnloadEvent) => {
      if (latest.current.active) event.preventDefault();
    };
    window.addEventListener("beforeunload", onUnload);
    return () => {
      remove();
      window.removeEventListener("beforeunload", onUnload);
    };
  }, []);
  // Without edits there is nothing to ask about.
  useEffect(() => {
    if (active) return;
    pending.current = null;
    setAsking(false);
  }, [active]);
  const leave = useCallback(() => {
    const go = pending.current;
    pending.current = null;
    setAsking(false);
    go?.();
  }, []);
  const stay = useCallback(() => {
    pending.current = null;
    setAsking(false);
  }, []);
  return { asking, leave, stay };
}

/** The page's question, in its save bar or decision box: stay with the edits, or leave without them. */
export function LeaveConfirm({ leaving, edits }: { leaving: Leaving; edits: string }) {
  // The question takes the focus, so Enter or Space answers Stay.
  const stay = useRef<HTMLButtonElement>(null);
  useEffect(() => stay.current?.focus(), []);
  return (
    <span class="confirm" role="alertdialog" aria-label="Unsaved edits">
      <span>Leave without {edits}?</span>
      <button type="button" onClick={leaving.stay} ref={stay}>
        Stay
      </button>
      <button type="button" class="danger" onClick={leaving.leave}>
        Leave
      </button>
    </span>
  );
}
