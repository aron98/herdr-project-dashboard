/**
 * New project (§3.4): the settings `board project add` takes and a clone
 * path per node, with Create. The engine's problems show under the fields;
 * the new project's board opens.
 */
import { isSettingsTable } from "@herdr-board/core/settings-editor";
import {
  cloneField,
  missingProjectFields,
  newProjectBody,
  newProjectProblems,
  PROJECT_FIELD_INFO,
  PROJECT_FIELDS,
  PROJECTS_PATH,
  type ProjectField,
  type ProjectText,
  projectFieldLabel,
  projectFormDirty,
  withoutField,
} from "@herdr-board/core/view-actions";
import { useEffect, useState } from "preact/hooks";
import { ApiFailure, post } from "./api.ts";
import { FormBar, type FormMessage, FormRow, useSaveKey } from "./form.tsx";
import { useLeaveGuard } from "./leave.tsx";
import { useResource } from "./resource.ts";
import { boardPath } from "./routes.ts";
import { Section } from "./settings-editor.tsx";
import type { SettingsAnswer } from "./settings-form.ts";

export function NewProjectPage({
  revision,
  navigate,
  onSessionEnded,
}: {
  revision: number;
  navigate: (href: string) => void;
  onSessionEnded: () => void;
}) {
  const [text, setText] = useState<ProjectText>({});
  const [problems, setProblems] = useState<ReadonlyMap<string, string[]>>(new Map());
  const [message, setMessage] = useState<FormMessage>(null);
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const settings = useResource<SettingsAnswer>("/v1/settings", revision, onSessionEnded);
  const table = settings.data?.effective.nodes;
  const nodes = isSettingsTable(table) ? Object.keys(table) : ["self"];
  const leaving = useLeaveGuard(projectFormDirty(text) && created === null, () => false);
  // Once created there is nothing to ask about: the guard is off by now.
  useEffect(() => {
    if (created !== null) navigate(boardPath(created));
  }, [created, navigate]);

  const missing = missingProjectFields(text);
  const create = async () => {
    if (busy || created !== null || missing.length > 0) return;
    setBusy(true);
    setMessage(null);
    try {
      const answer = await post<{ project: { slug: string } }>(PROJECTS_PATH, newProjectBody(text));
      setCreated(answer.project.slug);
    } catch (error) {
      if (error instanceof ApiFailure && error.signedOut) onSessionEnded();
      const refused = newProjectProblems(error);
      setProblems(refused.fields);
      setMessage({ text: refused.message, error: true });
    } finally {
      setBusy(false);
    }
  };
  useSaveKey(create);

  const row = (field: ProjectField, hint: string) => {
    const id = `project-${field}`;
    const edit = (value: string) => {
      setText((current) => ({ ...current, [field]: value }));
      setProblems((current) => withoutField(current, field));
    };
    return (
      <FormRow key={field} id={id} label={projectFieldLabel(field)} problems={problems.get(field)}>
        {field === "default_node" ? (
          <select
            id={id}
            value={text[field] ?? ""}
            onChange={(event) => edit(event.currentTarget.value)}
          >
            <option value="">{hint}</option>
            {nodes.map((node) => (
              <option key={node} value={node}>
                {node}
              </option>
            ))}
          </select>
        ) : (
          <input
            id={id}
            type="text"
            value={text[field] ?? ""}
            placeholder={hint}
            spellcheck={false}
            onInput={(event) => edit(event.currentTarget.value)}
          />
        )}
      </FormRow>
    );
  };

  return (
    <div class="ticket-page" data-testid="new-project">
      <h1>New project</h1>
      <Section id="project" title="Project">
        <div class="fields">
          {PROJECT_FIELDS.map((field) => row(field, PROJECT_FIELD_INFO[field].hint))}
        </div>
      </Section>
      <Section id="clones" title="Clones">
        <div class="fields">
          {nodes.map((node) =>
            row(cloneField(node), "where the repository is cloned on this node"),
          )}
        </div>
      </Section>
      <FormBar message={message} leaving={leaving} unsaved="creating this project">
        {missing.length > 0 && <span class="muted">Needs {missing.join(", ")}</span>}
        <button
          type="button"
          class="primary"
          disabled={busy || missing.length > 0}
          onClick={create}
        >
          {busy ? "Creating…" : "Create"}
        </button>
      </FormBar>
    </div>
  );
}
