/**
 * Pausing and deleting projects on the web (§3.4, §7.1): Pause and Resume,
 * for one project (Board, project settings) and for all of them (Home), and
 * the Pause and delete section of a project's settings. Wording and rules
 * come from `@herdr-board/core/view-actions`, as in the mods.
 */
import type { PauseResult, ProjectPause, RemovalPreview, RemovalResult } from "@herdr-board/core";
import {
  canResume,
  type PausedAgents,
  type ProjectMessage,
  pauseDone,
  pausedText,
  pausePath,
  pauseQuestion,
  projectFailed,
  projectPath,
  removalBody,
  removalChanged,
  removalDone,
  removalGoes,
  removalNamed,
  removalPath,
  removalStays,
  removalWarnings,
  resumeDone,
} from "@herdr-board/core/view-actions";
import { useState } from "preact/hooks";
import { ApiFailure, api, post, send } from "./api.ts";
import { FormRow } from "./form.tsx";
import { homePath } from "./routes.ts";
import { Confirm, RunActionNote } from "./run-actions.tsx";
import { Section } from "./settings-editor.tsx";
import "./projects.css";

interface PauseControlProps {
  /** `null`: every project. */
  project: string | null;
  paused: ProjectPause | { since: string } | undefined;
  reload: () => void;
  onSessionEnded: () => void;
}

/** Whether it is paused, and Pause (which asks about the running agents) or Resume. */
export function PauseControl({ project, paused, reload, onSessionEnded }: PauseControlProps) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<ProjectMessage | null>(null);
  const act = async (failed: string, work: () => Promise<ProjectMessage>) => {
    if (busy) return;
    setAsking(false);
    setBusy(true);
    setMessage(null);
    try {
      setMessage(await work());
    } catch (error) {
      if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
      setMessage(projectFailed(failed, error));
    } finally {
      setBusy(false);
    }
    reload();
  };
  const pause = (agents: PausedAgents) =>
    act("Not paused", async () =>
      pauseDone(project, agents, await post<PauseResult>(pausePath(project, "pause"), { agents })),
    );
  const resume = () =>
    act("Not resumed", async () => {
      await post(pausePath(project, "resume"), {});
      return resumeDone(project);
    });
  const what = project === null ? "everything" : "project";
  const question = pauseQuestion(project);
  // Everything's pause is lifted on Home, not for one project.
  const isResumable =
    paused !== undefined && (project === null || canResume(paused as ProjectPause));
  return (
    <div class="pause-control" data-testid={project === null ? "pause-all" : "pause-project"}>
      {paused !== undefined && (
        <span class="paused" role="status">
          ⏸ {pausedText(paused)}
        </span>
      )}
      {paused !== undefined && !isResumable && <a href={homePath()}>Resume everything on Home</a>}
      {asking ? (
        <Confirm
          label={`Pause ${what}`}
          question={{ text: question.text, keep: question.keep, act: question.end }}
          keep={() => setAsking(false)}
          act={() => pause("end")}
          other={{ label: question.finish, choose: () => pause("finish") }}
        />
      ) : (
        (paused === undefined || isResumable) && (
          <button
            type="button"
            disabled={busy}
            onClick={() => (paused === undefined ? setAsking(true) : resume())}
          >
            {busy ? "Sending…" : `${paused === undefined ? "Pause" : "Resume"} ${what}`}
          </button>
        )
      )}
      <RunActionNote message={message} />
    </div>
  );
}

/** A project's Pause and delete section. */
export function ProjectActions({
  project,
  paused,
  reload,
  onDeleted,
  onSessionEnded,
}: {
  project: string;
  paused: ProjectPause | undefined;
  reload: () => void;
  onDeleted: (result: RemovalResult) => void;
  onSessionEnded: () => void;
}) {
  return (
    <Section id="project-actions" title="Pause and delete">
      <PauseControl
        project={project}
        paused={paused}
        reload={reload}
        onSessionEnded={onSessionEnded}
      />
      <DeleteProject project={project} onDeleted={onDeleted} onSessionEnded={onSessionEnded} />
    </Section>
  );
}

/** Delete: what the project holds first, then its name, then the deletion. */
function DeleteProject({
  project,
  onDeleted,
  onSessionEnded,
}: {
  project: string;
  onDeleted: (result: RemovalResult) => void;
  onSessionEnded: () => void;
}) {
  const [preview, setPreview] = useState<RemovalPreview | null>(null);
  const [typed, setTyped] = useState("");
  const [closing, setClosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<ProjectMessage | null>(null);
  const work = async (failed: string, request: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await request();
    } catch (error) {
      if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
      const now = removalChanged(error);
      if (now !== null) setPreview(now);
      setMessage(projectFailed(failed, error));
    } finally {
      setBusy(false);
    }
  };
  const look = () =>
    work("Not looked at", async () => setPreview(await api<RemovalPreview>(removalPath(project))));
  const remove = (seen: RemovalPreview) =>
    work("Not deleted", async () =>
      onDeleted(
        await send<RemovalResult>(
          "DELETE",
          projectPath(project),
          removalBody(seen, typed, closing),
        ),
      ),
    );
  if (preview === null) {
    return (
      <div class="delete-project">
        <button type="button" class="danger" disabled={busy} onClick={look}>
          {busy ? "Looking at what it holds…" : "Delete project…"}
        </button>
        <RunActionNote message={message} />
      </div>
    );
  }
  const warnings = removalWarnings(preview);
  return (
    <div class="delete-project" data-testid="delete-project">
      <Lines title={`Deleting ${preview.name} takes away`} lines={removalGoes(preview)} />
      {warnings.length > 0 && <Lines title="Not merged" lines={warnings} problem />}
      <Lines title="These stay" lines={removalStays(preview)} />
      {preview.pull_requests.length > 0 && (
        <label>
          <input
            type="checkbox"
            checked={closing}
            onChange={(event) => setClosing(event.currentTarget.checked)}
          />{" "}
          Close its open pull requests
        </label>
      )}
      <FormRow id="delete-name" label={`Type ${preview.name} to delete it`}>
        <input
          id="delete-name"
          type="text"
          value={typed}
          spellcheck={false}
          autocomplete="off"
          onInput={(event) => setTyped(event.currentTarget.value)}
        />
      </FormRow>
      <div class="delete-buttons">
        <button type="button" disabled={busy} onClick={() => setPreview(null)}>
          Keep it
        </button>
        <button
          type="button"
          class="danger"
          disabled={busy || !removalNamed(preview, typed)}
          onClick={() => remove(preview)}
        >
          {busy ? "Deleting…" : "Delete project"}
        </button>
      </div>
      <RunActionNote message={message} />
    </div>
  );
}

/** What is left to say of a project that was deleted, with the command that puts it back. */
export function DeletedProject({ result }: { result: RemovalResult }) {
  return (
    <div class="settings deleted-project" data-testid="deleted-project">
      <h1>{result.project}</h1>
      {removalDone(result).map((line) => (
        <p key={line} role="status">
          {line}
        </p>
      ))}
      <p>
        <a href={homePath()}>Home</a>
      </p>
    </div>
  );
}

function Lines({
  title,
  lines,
  problem = false,
}: {
  title: string;
  lines: readonly string[];
  problem?: boolean;
}) {
  return (
    <div class={problem ? "problem" : ""}>
      <h3>{title}</h3>
      <ul>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}
