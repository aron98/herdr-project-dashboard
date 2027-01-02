/**
 * Restart, Take over and Cancel run (§7.8) on a run, for the Home page's
 * inbox and the Ticket page's Runs tab. Which actions apply, the question
 * asked before Take over, Cancel run and a restart that approves permission
 * sets again (§7.12), and what the engine's answer or
 * refusal says come from `@herdr-board/core/run-actions`, as in the mods.
 */
import {
  asksFirst,
  RUN_ACTION_LABELS,
  type RunAction,
  type RunActionMessage,
  runActionDone,
  runActionFailed,
  runActionPath,
  runActionQuestion,
} from "@herdr-board/core/run-actions";
import { useEffect, useRef, useState } from "preact/hooks";
import { ApiFailure, post } from "./api.ts";

export type { RunActionMessage };

export interface RunActionsProps {
  /** The run's id. */
  run: string;
  /** The ticket's key, or what names a planning run. */
  subject: string;
  /** Whether the run has a ticket; a planning run has none. */
  hasTicket: boolean;
  actions: readonly RunAction[];
  /** The permission sets a restart approves again; it then asks first (§7.12). */
  restartSets?: readonly string[] | undefined;
  /** What happened, or why not; the caller shows it, since the item may go. */
  onMessage: (message: RunActionMessage) => void;
  /** Reload after an action, whether it worked or not. */
  reload: () => void | Promise<void>;
  /** The session expired: back to sign-in. */
  onSessionEnded: () => void;
}

export function RunActions({
  run,
  subject,
  hasTicket,
  actions,
  restartSets = [],
  onMessage,
  reload,
  onSessionEnded,
}: RunActionsProps) {
  const [asking, setAsking] = useState<RunAction | null>(null);
  const [acting, setActing] = useState<RunAction | null>(null);
  // Keeping the run gives the focus back to the button that asked.
  const buttons = useRef(new Map<RunAction, HTMLButtonElement>());
  const kept = useRef<RunAction | null>(null);
  useEffect(() => {
    if (asking !== null || kept.current === null) return;
    buttons.current.get(kept.current)?.focus();
    kept.current = null;
  }, [asking]);

  const act = async (action: RunAction, confirmed = false) => {
    if (acting !== null) return;
    if (asksFirst(action, restartSets) && !confirmed) {
      setAsking(action);
      return;
    }
    setAsking(null);
    setActing(action);
    try {
      onMessage(runActionDone(action, subject, await post(runActionPath(run, action))));
    } catch (error) {
      if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
      onMessage(runActionFailed(action, subject, error));
    } finally {
      setActing(null);
    }
    await reload();
  };

  if (asking !== null) {
    const question = runActionQuestion(asking, subject, hasTicket, restartSets);
    return (
      <div class="run-actions">
        <Confirm
          label={RUN_ACTION_LABELS[asking]}
          question={question}
          keep={() => {
            kept.current = asking;
            setAsking(null);
          }}
          act={() => act(asking, true)}
        />
      </div>
    );
  }
  return (
    <div class="run-actions">
      {actions.map((action) => (
        <button
          key={action}
          type="button"
          data-action={action}
          disabled={acting !== null}
          ref={(el) => {
            if (el) buttons.current.set(action, el);
            else buttons.current.delete(action);
          }}
          onClick={() => act(action)}
        >
          {acting === action ? "Sending…" : RUN_ACTION_LABELS[action]}
        </button>
      ))}
    </div>
  );
}

/**
 * The question before an action. The answer that changes nothing has the
 * focus, so Enter picks it, and so does Esc. `other` is a third answer, and
 * `more` are others that act.
 */
export function Confirm({
  label,
  question,
  keep,
  act,
  other,
  more = [],
}: {
  label: string;
  question: { text: string; keep: string; act: string };
  keep: () => void;
  act: () => void;
  other?: { label: string; choose: () => void } | undefined;
  more?: readonly { label: string; choose: () => void }[] | undefined;
}) {
  const keepButton = useRef<HTMLButtonElement>(null);
  useEffect(() => keepButton.current?.focus(), []);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    keep();
  };
  return (
    <span class="confirm" role="alertdialog" aria-label={label} onKeyDown={onKeyDown}>
      <span>{question.text}</span>
      <button type="button" onClick={keep} ref={keepButton}>
        {question.keep}
      </button>
      {other && (
        <button type="button" onClick={other.choose}>
          {other.label}
        </button>
      )}
      <button type="button" class="danger" onClick={act}>
        {question.act}
      </button>
      {more.map(({ label, choose }) => (
        <button key={label} type="button" class="danger" onClick={choose}>
          {label}
        </button>
      ))}
    </span>
  );
}

/** The line that says what an action did, or why not. */
export function RunActionNote({ message }: { message: RunActionMessage | null }) {
  if (message === null) return null;
  return (
    <p
      role={message.error ? "alert" : "status"}
      class={message.error ? "problem" : "note"}
      data-testid="run-action-message"
    >
      {message.text}
    </p>
  );
}
