/**
 * Writing an issue without losing what someone changes on it meanwhile
 * (§14.5). Each write takes its turn, reads the issue again, and is sent at
 * once, only when the issue is still what the write was worked out from.
 */
import type { TicketBase } from "@herdr-board/core";
import {
  type GitHubIssues,
  IssueChanged,
  type IssueWrite,
  labelNames,
  type OrgProject,
  type RestIssue,
  sameContent,
} from "../forge/github/issues.ts";

/** What is to change of an issue. */
export interface IssueChange {
  write: IssueWrite;
  /** All the labels it is to have: the difference is written, one label at a time. */
  labels: readonly string[];
  /** Its project field's option, from the one it was read with. */
  option?:
    | { project: OrgProject; from: string | null; to: string | null; id: string | null }
    | undefined;
}

export interface Written {
  /** The latest `updated_at` GitHub gave. */
  updatedAt: string;
  /** Whether anything was sent. */
  wrote: boolean;
  /** The issue isn't what the writes leave: someone changed it as they were made. */
  unexpected: boolean;
}

/** Whether a read is from before another: GitHub's copies may lag behind. */
export function older(a: Pick<RestIssue, "updated_at">, b: Pick<RestIssue, "updated_at">): boolean {
  return Date.parse(a.updated_at) < Date.parse(b.updated_at);
}

/**
 * Changes an issue as `read`; throws {@link IssueChanged} when it no longer is.
 * `starting` runs first, unless there is nothing to write. `current` says
 * whether the ticket is still what the change was worked out from: right
 * before each request, one that isn't holds it back in the same way.
 */
export async function writeIssue(
  issues: GitHubIssues,
  read: RestIssue,
  change: IssueChange,
  { starting, current: still }: { starting?: () => Promise<void>; current?: () => boolean } = {},
): Promise<Written> {
  const { number } = read;
  const { write, option } = change;
  /** The issue as the writes so far leave it. */
  let expected = read;
  let wrote = false;
  let unexpected = false;
  const unchanged = () => {
    if (still?.() === false) throw new IssueChanged(number);
  };
  const check = (fresh: RestIssue) => {
    unchanged();
    if (older(fresh, expected) || !sameContent(fresh, expected)) throw new IssueChanged(number);
    expected = { ...expected, updated_at: fresh.updated_at };
  };
  const answered = (issue: RestIssue) => {
    if (older(issue, expected)) return;
    if (!sameContent(issue, expected)) unexpected = true;
    expected = { ...expected, updated_at: issue.updated_at };
  };
  const before = async () => check(await issues.get(number));

  const has = (list: readonly string[], label: string) =>
    list.some((l) => l.toLowerCase() === label.toLowerCase());
  const current = labelNames(read);
  const adds = [...new Set(change.labels)].filter((l) => !has(current, l));
  const removes = current.filter((l) => !has(change.labels, l));
  if (Object.keys(write).length + adds.length + removes.length > 0 || option) await starting?.();

  if (Object.keys(write).length > 0) {
    const answer = await issues.change(number, (fresh) => {
      check(fresh);
      return write;
    });
    const { type, ...fields } = write;
    expected = {
      ...expected,
      ...(fields as Partial<RestIssue>),
      ...(type !== undefined ? { type: type === null ? null : { name: type } } : {}),
    };
    wrote = true;
    answered(answer);
  }

  if (adds.length > 0) {
    await issues.addLabels(number, adds, before);
    expected = { ...expected, labels: [...expected.labels, ...adds] };
  }
  for (const label of removes) {
    await issues.removeLabel(number, label, before);
    expected = { ...expected, labels: labelNames(expected).filter((l) => l !== label) };
  }
  if (adds.length + removes.length > 0) {
    wrote = true;
    // These answers don't have the issue.
    answered(await issues.get(number));
  }

  if (option) {
    await issues.setProjectOption(option.project, read.node_id, option.id, (now) => {
      if (now?.toLowerCase() !== option.from?.toLowerCase()) throw new IssueChanged(number);
      unchanged();
    });
    wrote = true;
  }
  return { updatedAt: expected.updated_at, wrote, unexpected };
}

/**
 * Writes the hidden line onto an issue's body as it is right now. The rest of
 * what is read then isn't used, so the base stays with what was read before,
 * and the issue is read again (§14.6).
 */
export async function writeLine(
  issues: GitHubIssues,
  read: RestIssue,
  body: (now: string) => string,
): Promise<RestIssue> {
  return issues.change(read.number, (fresh) => {
    if (older(fresh, read)) throw new IssueChanged(read.number);
    return { body: body(fresh.body ?? "") };
  });
}

/** Notes in a base that its issue was written after it was read. */
export function unsettle(
  base: TicketBase,
  why: NonNullable<TicketBase["unsettled"]>,
  updatedAt?: string,
): void {
  base.unsettled = why;
  if (
    updatedAt !== undefined &&
    (base.updated_at === null || Date.parse(updatedAt) > Date.parse(base.updated_at))
  ) {
    base.updated_at = updatedAt;
  }
}

/**
 * Whether an issue was read in the second it changed, so another change may
 * share its `updated_at` (§14.6). A second more is for GitHub's own clocks.
 */
export function readTooSoon(read: RestIssue, now: Date): boolean {
  const at = Date.parse(read.read_at ?? now.toISOString());
  return !(at - Date.parse(read.updated_at) >= 2000);
}
