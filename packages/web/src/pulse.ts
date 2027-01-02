/**
 * The pulse rows on the web (§3.1 Level 0), worded as the pulse drawer
 * (`mods/board-pulse/pulse.js`): progress, `⚑`, `●`, `⛔` and `⏲`.
 */
import type { PulseRow, PulseState } from "@herdr-board/core";

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const DAY_MS = 24 * 60 * 60 * 1000;

/** What each state is called, for people who can't tell the colours apart. */
export const STATE_LABELS: Readonly<Record<PulseState, string>> = {
  blocked: "blocked",
  needs_you: "needs you",
  working: "working",
  idle: "idle",
};

export interface PulseRowView {
  project: string;
  state: PulseState;
  /** The progress bar's filled share, 0 to 1. */
  fill: number;
  /** Such as `58%`, or `–` with nothing to count. */
  percent: string;
  inbox: number;
  running: number;
  blocked: number;
  /** `⏸ paused`, `⏲ Mon 06:00`, `✓ idle`, or empty. */
  schedule: string;
}

export function rowView(row: PulseRow, now: Date): PulseRowView {
  const { percent } = row.progress;
  let schedule = "";
  if (row.paused) schedule = "⏸ paused";
  else if (row.next_run) schedule = `⏲ ${formatNextRun(new Date(row.next_run.at), now)}`;
  else if (row.state === "idle") schedule = "✓ idle";
  return {
    project: row.project,
    state: row.state,
    fill: percent === null ? 0 : percent / 100,
    percent: percent === null ? "–" : `${percent}%`,
    inbox: row.inbox,
    running: row.running,
    blocked: row.blocked,
    schedule,
  };
}

/** A next run in local time: `06:00` today, `Mon 06:00` within the week, `12 Jan 06:00` later. */
export function formatNextRun(at: Date, now: Date): string {
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const sameDay =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  if (sameDay) return time;
  if (at.getTime() - now.getTime() < 6 * DAY_MS) return `${WEEKDAYS[at.getDay()]} ${time}`;
  return `${at.getDate()} ${MONTHS[at.getMonth()]} ${time}`;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}
