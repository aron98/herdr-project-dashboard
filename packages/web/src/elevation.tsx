/**
 * The person's sign-off of a ticket's permission sets (§3.1, §7.12): each
 * requested set with what it adds, who asked and why, and Approve and
 * Refuse, which both ask first. Wording and rules come from
 * `@herdr-board/core/run-actions`, as in the mods.
 */
import {
  askedBy,
  ELEVATION_ACTION_LABELS,
  type ElevationAction,
  type ElevationView,
  elevationActions,
  elevationDone,
  elevationFailed,
  elevationPath,
  elevationQuestion,
  elevationSets,
  REQUEST_STATES,
  type RequestedSet,
  setAdds,
  type TicketPermissionsView,
} from "@herdr-board/core/run-actions";
import { changeSet, setsChange } from "@herdr-board/core/ticket-dialog";
import type { ComponentChildren } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { ApiFailure, post } from "./api.ts";
import { Confirm, type RunActionMessage } from "./run-actions.tsx";
import "./elevation.css";

/** One requested set: its name and description, what it adds, who asked and why. */
export function SetDetails({ set, children }: { set: RequestedSet; children?: ComponentChildren }) {
  return (
    <li class="requested-set" data-set={set.set}>
      <strong>{set.set}</strong>
      {set.description !== "" && <span> {set.description}</span>} {children}
      {setAdds(set).map((line) => (
        <span key={line} class="adds">
          {line}
        </span>
      ))}
      <span class="muted asked">{askedBy(set)}</span>
    </li>
  );
}

/** What weakens the project's sandbox, and why sets can't be approved. */
export function ElevationNotes({
  refusal,
  marks,
}: Pick<ElevationView, "marks"> & { refusal: ElevationView["refusal"] }) {
  return (
    <>
      {marks.map((mark) => (
        <p key={mark} class="sets-mark">
          ⚠ {mark}
        </p>
      ))}
      {refusal !== null && <p class="problem">Can't be approved: {refusal.message}.</p>}
    </>
  );
}

/** A set's state next to its name: pre-approved, approved, or needing sign-off. */
export function SetState({ set }: { set: RequestedSet }) {
  return (
    <span class={`set-state ${set.state === "pre_approved" ? "muted" : "needs"}`}>
      {REQUEST_STATES[set.state]}
    </span>
  );
}

/**
 * The sets a ticket asks for, to edit on its Details tab (§3.1, §7.12): each
 * with its state, Remove, and Ask for another. `text` is the form's edit
 * (`changeSet`); nothing changes until Save.
 */
export function TicketSets({
  view,
  text,
  onText,
}: {
  view: TicketPermissionsView;
  text: string;
  onText: (text: string) => void;
}) {
  const { add, remove } = setsChange(text);
  const available = view.available.filter((set) => !add.includes(set.name));
  return (
    <div data-testid="ticket-sets">
      <ul class="sets">
        {view.requests.map((set) => {
          const removed = remove.includes(set.set);
          return (
            <SetDetails key={set.set} set={set}>
              {removed ? <span class="set-state">removed on save</span> : <SetState set={set} />}
              <button
                type="button"
                aria-label={`${removed ? "Keep" : "Remove"} ${set.set}`}
                onClick={() => onText(changeSet(text, set.set, removed, true))}
              >
                {removed ? "Keep" : "Remove"}
              </button>
            </SetDetails>
          );
        })}
        {add.map((name) => (
          <li key={name} class="requested-set" data-set={name}>
            <strong>{name}</strong> <span class="set-state">asked for on save</span>
            <button
              type="button"
              aria-label={`Remove ${name}`}
              onClick={() => onText(changeSet(text, name, false, false))}
            >
              Remove
            </button>
          </li>
        ))}
      </ul>
      {view.requests.length === 0 && add.length === 0 && (
        <p class="hint">none beyond the default</p>
      )}
      {available.length > 0 && (
        <select
          id="field-permissions"
          value=""
          onChange={(event) => {
            const name = event.currentTarget.value;
            event.currentTarget.value = "";
            if (name !== "") onText(changeSet(text, name, true, false));
          }}
        >
          <option value="">Ask for a set…</option>
          {available.map((set) => (
            <option key={set.name} value={set.name}>
              {set.description === "" ? set.name : `${set.name}: ${set.description}`}
            </option>
          ))}
        </select>
      )}
      <ElevationNotes refusal={view.refusal} marks={view.marks} />
    </div>
  );
}

export interface ElevationProps {
  /** The ticket's key. */
  ticket: string;
  view: ElevationView;
  /** What happened, or why not; the caller shows it, since the item goes. */
  onMessage: (message: RunActionMessage) => void;
  reload: () => void | Promise<void>;
  onSessionEnded: () => void;
}

/** What an `elevation` inbox item shows, with Approve and Refuse. */
export function Elevation({ ticket, view, onMessage, reload, onSessionEnded }: ElevationProps) {
  // The sets are the ones asked about: one asked for since isn't approved unseen.
  const [asking, setAsking] = useState<{ action: ElevationAction; sets: string[] } | null>(null);
  const [acting, setActing] = useState(false);
  const buttons = useRef(new Map<ElevationAction, HTMLButtonElement>());
  const kept = useRef<ElevationAction | null>(null);
  useEffect(() => {
    if (asking !== null || kept.current === null) return;
    buttons.current.get(kept.current)?.focus();
    kept.current = null;
  }, [asking]);

  const act = async (action: ElevationAction, sets: string[]) => {
    setAsking(null);
    setActing(true);
    try {
      await post(elevationPath(ticket, action), { sets });
      onMessage(elevationDone(action, ticket, sets));
    } catch (error) {
      if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
      onMessage(elevationFailed(action, ticket, error));
    } finally {
      setActing(false);
    }
    await reload();
  };

  return (
    <div class="elevation" data-testid="elevation">
      <ul class="sets">
        {view.sets.map((set) => (
          <SetDetails key={set.set} set={set} />
        ))}
      </ul>
      <ElevationNotes refusal={view.refusal} marks={view.marks} />
      <div class="run-actions">
        {asking !== null ? (
          <Confirm
            label={ELEVATION_ACTION_LABELS[asking.action]}
            question={elevationQuestion(asking.action, ticket, asking.sets)}
            keep={() => {
              kept.current = asking.action;
              setAsking(null);
            }}
            act={() => act(asking.action, asking.sets)}
          />
        ) : (
          elevationActions(view).map((action) => (
            <button
              key={action}
              type="button"
              data-action={action}
              disabled={acting}
              ref={(el) => {
                if (el) buttons.current.set(action, el);
                else buttons.current.delete(action);
              }}
              onClick={() => setAsking({ action, sets: elevationSets(view, action) })}
            >
              {ELEVATION_ACTION_LABELS[action]}
            </button>
          ))
        )}
      </div>
    </div>
  );
}
