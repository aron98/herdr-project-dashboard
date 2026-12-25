/** New from prompt (§3.1, §9.1): the planning run `board plan` starts. */
import type { Run } from "../model/run.ts";

export function planPath(project: string): string {
  return `/v1/projects/${encodeURIComponent(project)}/plan`;
}

/** What `POST /v1/projects/:slug/plan` answered: a run that failed to start is an answer too. */
export function planOutcome(answer: { run: Pick<Run, "id" | "state" | "error"> }): {
  text: string;
  error: boolean;
} {
  const { id, state, error } = answer.run;
  if (state === "failed") {
    return { text: `Planning run ${id} failed: ${error ?? "it didn't start"}`, error: true };
  }
  return { text: `Planning run ${id} started. Its draft arrives in the inbox.`, error: false };
}
