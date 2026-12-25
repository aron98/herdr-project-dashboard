/** Form rows and the save bar of the pages that create things and of the schedule editor (§3.4). */
import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { LeaveConfirm, type Leaving } from "./leave.tsx";

export type FormMessage = { text: string; error: boolean } | null;

/** ⌘S or Ctrl+S on the page. */
export function useSaveKey(save: () => void): void {
  const latest = useRef(save);
  latest.current = save;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        latest.current();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
}

/** A field's label, its input and the engine's problems with it. */
export function FormRow({
  id,
  label,
  edited = false,
  problems = [],
  children,
}: {
  id: string;
  label: string;
  edited?: boolean;
  problems?: readonly string[] | undefined;
  children: ComponentChildren;
}) {
  return (
    <div class={`field${edited ? " edited" : ""}${problems.length > 0 ? " invalid" : ""}`}>
      <label for={id}>{label}</label>
      <div class="field-input">
        {children}
        {problems.map((problem) => (
          <p key={problem} class="field-problem" role="alert">
            {problem}
          </p>
        ))}
      </div>
    </div>
  );
}

/** The bar under a form: what happened, or the question on leaving, else its buttons. */
export function FormBar({
  message,
  leaving,
  unsaved,
  children,
}: {
  message: FormMessage;
  leaving: Leaving;
  /** What leaving would lose, such as `creating this ticket`. */
  unsaved: string;
  children: ComponentChildren;
}) {
  return (
    <div class="save-bar">
      {message && (
        <span role={message.error ? "alert" : "status"} class={message.error ? "problem" : "note"}>
          {message.text}
        </span>
      )}
      <span class="spacer" />
      {leaving.asking ? <LeaveConfirm leaving={leaving} edits={unsaved} /> : children}
    </div>
  );
}
