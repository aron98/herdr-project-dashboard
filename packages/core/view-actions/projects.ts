/**
 * Pausing, resuming and deleting projects in the views and the CLI (§7.1,
 * §13.3): the requests, the questions before them and what they say after.
 */
import type {
  EndingRun,
  PauseResult,
  ProjectPause,
  RemovalPreview,
  RemovalResult,
  UnmergedWork,
} from "../model/pause.ts";
import { shortTime } from "../ticket-dialog/ticket.ts";
import { codeOf, detailsOf, messageOf } from "./refusal.ts";

/** What becomes of a paused project's running agents. */
export type PausedAgents = "finish" | "end";

/** The pause, or its end, of a project, or of everything (`null`). */
export function pausePath(project: string | null, action: "pause" | "resume"): string {
  return project === null ? `/v1/${action}` : `${projectPath(project)}/${action}`;
}

/** Deletes the project, with {@link removalBody}. */
export function projectPath(project: string): string {
  return `/v1/projects/${encodeURIComponent(project)}`;
}

/** What the project holds (`GET`). */
export function removalPath(project: string): string {
  return `${projectPath(project)}/removal`;
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// ── Pausing ──────────────────────────────────────────────────────────────────

/** The line of a paused project, or of everything. */
export function pausedText(paused: { since: string; all?: boolean }): string {
  const what = paused.all === false ? "Paused" : "Everything is paused";
  return `${what} since ${shortTime(paused.since)}: nothing starts`;
}

/** Whether the project can be resumed by itself: not while everything is paused. */
export function canResume(paused: ProjectPause | null | undefined): boolean {
  return paused != null && !paused.all;
}

/** The question before a pause: `keep` changes nothing. */
export interface PauseQuestion {
  text: string;
  keep: string;
  finish: string;
  end: string;
}

export function pauseQuestion(project: string | null): PauseQuestion {
  return {
    text: `Pause ${project ?? "every project"}? Nothing starts there until you resume it. What about the agents that are running?`,
    keep: "Don't pause",
    finish: "Pause, let them finish",
    end: "Pause, end them now",
  };
}

/** What an action or a refusal says, in a line of its own. */
export interface ProjectMessage {
  text: string;
  error: boolean;
}

function named(runs: readonly EndingRun[]): string {
  return runs.map((r) => `${r.ticket ?? r.run} on ${r.node}`).join(", ");
}

/** @param agents What was asked for. */
export function pauseDone(
  project: string | null,
  agents: PausedAgents,
  { running }: PauseResult,
): ProjectMessage {
  const paused = `Paused ${project ?? "every project"}.`;
  if (running.length === 0) {
    return { text: agents === "end" ? `${paused} No agent is left.` : paused, error: false };
  }
  return agents === "finish"
    ? {
        text: `${paused} ${count(running.length, "agent finishes its run", "agents finish their runs")}: ${named(running)}.`,
        error: false,
      }
    : {
        text: `${paused} ${count(running.length, "agent couldn't be ended yet, and is", "agents couldn't be ended yet, and are")} as soon as its node allows: ${named(running)}.`,
        error: true,
      };
}

export function resumeDone(project: string | null): ProjectMessage {
  return { text: `Resumed ${project ?? "everything"}.`, error: false };
}

/** @param failed What didn't happen, such as `Not paused`. */
export function projectFailed(failed: string, error: unknown): ProjectMessage {
  return { text: `${failed}: ${messageOf(error)}`, error: true };
}

// ── Deleting ─────────────────────────────────────────────────────────────────

/** One branch or worktree with work that isn't merged. */
export function unmergedText(work: UnmergedWork): string {
  const what = [
    ...(work.commits === 0
      ? []
      : [
          work.commits === null
            ? "commits that couldn't be compared with the base branch"
            : count(work.commits, "commit that isn't merged", "commits that aren't merged"),
        ]),
    ...(work.uncommitted === 0
      ? []
      : [`${count(work.uncommitted, "uncommitted change")}, lost with its worktree`]),
  ].join(" and ");
  const where = work.branch ?? work.worktree ?? work.ticket ?? "a worktree";
  return `${where} on ${work.node}: ${what}`;
}

/** What goes, a line each. */
export function removalGoes(preview: RemovalPreview): string[] {
  const { runs, chats, schedules, worktrees } = preview;
  const working = runs.filter((r) => r.kind !== "chat");
  return [
    `${count(preview.tickets, "ticket")} (${preview.open_tickets} open)`,
    ...(working.length === 0
      ? []
      : [
          `${count(working.length, "open run")}, ended: ${working.map((r) => `${r.ticket ?? r.kind} on ${r.node}`).join(", ")}`,
        ]),
    ...(chats === 0 ? [] : [`${count(chats, "open chat")}, ended`]),
    ...(schedules === 0 ? [] : [count(schedules, "schedule")]),
    ...(worktrees.length === 0
      ? []
      : [
          `${count(worktrees.length, "worktree")}: ${worktrees.map((w) => `${w.path} on ${w.node}`).join(", ")}`,
        ]),
  ];
}

/** What stays although the project goes, a line each. */
export function removalStays(preview: RemovalPreview): string[] {
  const { issues, pull_requests: pulls } = preview;
  return [
    "the clones and their branches",
    ...(pulls.length === 0
      ? []
      : [
          `${count(pulls.length, "open pull request")}, unless you have them closed: ${pulls.map((p) => p.url).join(", ")}`,
        ]),
    ...(issues.length === 0
      ? []
      : [`${count(issues.length, "linked issue")}: ${issues.map((i) => i.issue).join(", ")}`]),
  ];
}

/** What the person should know before, a line each: work that isn't merged first. */
export function removalWarnings(preview: RemovalPreview): string[] {
  return [
    ...preview.unmerged.map(unmergedText),
    ...preview.unknown_nodes.map(
      (node) =>
        `${node} can't be looked at now: work there may not be merged; it is cleaned up once it can be reached`,
    ),
  ];
}

/** The whole preview as the CLI prints it. */
export function removalLines(preview: RemovalPreview): string[] {
  const list = (title: string, lines: readonly string[]) =>
    lines.length === 0 ? [] : [title, ...lines.map((line) => `  ${line}`)];
  return [
    ...list(`Deleting ${preview.name} (${preview.project}) takes away:`, removalGoes(preview)),
    ...list("Not merged:", removalWarnings(preview)),
    ...list("These stay:", removalStays(preview)),
  ];
}

/** Whether what was typed names the project, so it can be deleted. */
export function removalNamed(preview: RemovalPreview, typed: string): boolean {
  const name = typed.trim();
  return name === preview.name || name === preview.project;
}

/** The `DELETE`'s body: what the person typed, and that they saw `preview`. */
export function removalBody(
  preview: RemovalPreview,
  typed: string,
  closePullRequests: boolean,
): Record<string, unknown> {
  return {
    name: typed.trim(),
    seen: preview.seen,
    ...(closePullRequests ? { close_pull_requests: true } : {}),
  };
}

/** What the project holds by now, when a deletion was refused since that changed. */
export function removalChanged(error: unknown): RemovalPreview | null {
  const { preview } = detailsOf(error);
  return codeOf(error) === "confirmation_required" && typeof preview === "object" && preview
    ? (preview as RemovalPreview)
    : null;
}

/** What was deleted and how to put it back, a line each. */
export function removalDone(result: RemovalResult): string[] {
  const { waiting_nodes: waiting, closed_pull_requests: closed } = result;
  return [
    `Deleted ${result.project}.`,
    `To put its folder back, on the engine's machine: ${result.restore}`,
    ...(closed.length === 0 ? [] : [`Closed: ${closed.map((p) => p.url).join(", ")}`]),
    ...(waiting.length === 0
      ? []
      : [`${waiting.join(", ")}: agents and worktrees there go once it can be reached.`]),
  ];
}
