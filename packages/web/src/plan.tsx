/** New from prompt (§3.1, §9.1): the board's sheet that starts a planning run. */
import { planOutcome, planPath } from "@herdr-board/core/view-actions";
import { useEffect, useRef, useState } from "preact/hooks";
import { ApiFailure, post } from "./api.ts";
import { LeaveConfirm, useLeaveGuard } from "./leave.tsx";

export function PlanSheet({
  project,
  onClose,
  onStarted,
  onSessionEnded,
}: {
  project: string;
  onClose: () => void;
  /** What the engine did, once a planning run started. */
  onStarted: (text: string) => void;
  onSessionEnded: () => void;
}) {
  const [prompt, setPrompt] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const typed = prompt.trim() !== "";
  const leaving = useLeaveGuard(typed, () => false);
  const field = useRef<HTMLTextAreaElement>(null);
  const keep = useRef<HTMLButtonElement>(null);
  useEffect(() => field.current?.focus(), []);
  useEffect(() => {
    if (asking) keep.current?.focus();
  }, [asking]);

  const start = async () => {
    if (busy || !typed) return;
    setBusy(true);
    setProblem(null);
    try {
      const outcome = planOutcome(await post(planPath(project), { prompt }));
      if (outcome.error) setProblem(outcome.text);
      else onStarted(outcome.text);
    } catch (error) {
      if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  // A typed prompt isn't thrown away by one key or click.
  const close = () => {
    if (typed) setAsking(true);
    else onClose();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      if (leaving.asking) leaving.stay();
      else if (asking) setAsking(false);
      else close();
    } else if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      start();
    }
  };
  return (
    <div class="sheet-backdrop">
      <div
        class="sheet ticket-page"
        role="dialog"
        aria-modal="true"
        aria-labelledby="plan-title"
        onKeyDown={onKeyDown}
      >
        <h2 id="plan-title">New from prompt</h2>
        <p class="muted">
          An agent reads {project} and drafts tickets. Nothing is created until you accept its draft
          from the inbox.
        </p>
        <label for="plan-prompt">What should be done?</label>
        <textarea
          id="plan-prompt"
          rows={8}
          value={prompt}
          ref={field}
          onInput={(event) => {
            setPrompt(event.currentTarget.value);
            setAsking(false);
          }}
        />
        {problem && (
          <p role="alert" class="problem">
            {problem}
          </p>
        )}
        <div class="actions">
          {leaving.asking ? (
            <LeaveConfirm leaving={leaving} edits="sending the prompt" />
          ) : asking ? (
            <span class="confirm" role="alertdialog" aria-label="Unsent prompt">
              <span>Close without sending the prompt?</span>
              <button type="button" ref={keep} onClick={() => setAsking(false)}>
                Keep writing
              </button>
              <button type="button" class="danger" onClick={onClose}>
                Close
              </button>
            </span>
          ) : (
            <>
              <button type="button" onClick={close}>
                Cancel
              </button>
              <button type="button" class="primary" disabled={busy || !typed} onClick={start}>
                {busy ? "Starting…" : "Start planning"}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
