/**
 * The settings page's content (§3.4, Settings): the engine's status from
 * `GET /v1/health` and the nodes from `GET /v1/nodes` (§13.3), in words.
 * Pure, so it is tested without a browser.
 */
import type { Health } from "@herdr-board/core";

/** A node as `GET /v1/nodes` answers it (§13.3). */
export interface NodeAnswer {
  node: string;
  roles: string[];
  runtime: string | null;
  max_agents: number | null;
  reachable: boolean;
  /** herdr-core's `connected`, `connecting`, `needs_login`, `unreachable`, or `unknown`. */
  state: string;
  message: string | null;
  running_agents: number | null;
  ssh: { host: string; target: string; via: boolean } | null;
  /** Whether a reachable worker can take runs; `null` when not checked (§4.3). */
  ready?: boolean | null;
  problems?: string[];
  warnings?: string[];
  /** A check after a change of its settings hasn't answered yet (§12.5). */
  check_pending?: boolean;
}

export interface NodesAnswer {
  checked_at: string;
  running_agents_error: string | null;
  nodes: NodeAnswer[];
}

/** How each of herdr-core's line states reads. */
const NODE_STATES: Record<string, string> = {
  connected: "Connected",
  connecting: "Connecting",
  needs_login: "Needs login",
  unreachable: "Unreachable",
  unknown: "Unknown to herdr-core",
};

export type Tone = "ok" | "warn" | "bad";

export interface HealthView {
  tone: Tone;
  /** "Everything is fine", "Degraded: 2 problems". */
  status: string;
  version: string;
  /** When the engine started: "08:00 today". */
  since: string;
  /** What the engine knows about the nodes' reachability. */
  nodes: string;
  /** The update state (§4.6), or null when the engine doesn't report one. */
  updates: string | null;
  problems: string[];
}

/** The engine's update state in words (§4.6): what waits or failed, and the channel. */
export function updateText(update: NonNullable<Health["update"]>, now: Date): string {
  const { available, last } = update;
  const channel = `channel ${update.channel}`;
  if (update.state === "switching") return `Switching to a new version (${channel})`;
  // An engine that can't switch never tried: an old mark says nothing here.
  if (available !== null && update.can_switch && update.failed.includes(available)) {
    return `The update to ${available} failed (${channel})`;
  }
  if (available !== null && update.state === "blocked") {
    return `${available} waits for the workers' board (${channel})`;
  }
  if (available !== null && update.state === "ready") {
    return `${available} is downloaded and verified (${channel})`;
  }
  if (available !== null) return `${available} is available (${channel})`;
  if (last?.result === "rolled_back") {
    return `The update to ${last.to} was rolled back ${when(last.at, now)} (${channel})`;
  }
  if (last?.result === "updated") {
    return `Updated to ${last.to} ${when(last.at, now)} (${channel})`;
  }
  return `No newer release known (${channel})`;
}

export function healthView(health: Health, now: Date): HealthView {
  const problems = [
    ...health.problems.invalid_files.map((file) => {
      const where = [
        file.field === undefined ? null : `field ${file.field}`,
        file.line === undefined ? null : `line ${file.line}`,
      ]
        .filter((part) => part !== null)
        .join(", ");
      return `${file.path}${where ? ` (${where})` : ""}: ${file.message}`;
    }),
    ...health.problems.unreachable_nodes.map((node) => `Node ${node.node}: ${node.message}`),
    ...(health.problems.stopped_parts ?? []).map(
      ({ part, message }) => `The engine's ${part} didn't start (it keeps trying): ${message}`,
    ),
  ];
  const count = problems.length;
  return {
    tone: health.status === "ok" ? "ok" : "bad",
    status:
      health.status === "ok"
        ? "Running, no problems"
        : `Running with ${count} problem${count === 1 ? "" : "s"}`,
    version: health.version,
    since: when(health.started_at, now),
    nodes:
      health.node_reachability === "unknown" || health.nodes_checked_at === null
        ? "The nodes haven't been checked yet."
        : `Nodes last checked ${when(health.nodes_checked_at, now)}.`,
    updates: health.update ? updateText(health.update, now) : null,
    problems,
  };
}

export interface NodeRow {
  node: string;
  tone: Tone;
  state: string;
  /** "control, worker". */
  roles: string;
  /** "1 running", "2 of 4 running", or "—" when they couldn't be counted. */
  agents: string;
  /** What to do, when it isn't reachable. */
  message: string | null;
  /** The herdr-core machine, for a worker known under another name. */
  machine: string | null;
  /** What a worker lacks to take runs, and its warnings. */
  problems: string[];
  /** What to do for a node herdr-core doesn't know. */
  hint: string | null;
}

export function nodeRows(answer: NodesAnswer): NodeRow[] {
  return answer.nodes.map((node) => ({
    node: node.node,
    tone: node.check_pending
      ? "warn"
      : node.reachable
        ? node.ready === false
          ? "warn"
          : "ok"
        : node.state === "connecting"
          ? "warn"
          : "bad",
    state: node.check_pending
      ? "checking…"
      : `${NODE_STATES[node.state] ?? node.state}${node.ready === false ? ", not ready" : ""}`,
    roles: node.roles.join(", "),
    agents: agentsText(node),
    message: node.message,
    machine: node.runtime !== null && node.runtime !== node.node ? node.runtime : null,
    problems: [...(node.problems ?? []), ...(node.warnings ?? [])],
    hint:
      node.state === "unknown" && !node.check_pending
        ? `Run hc machine add ${node.runtime ?? node.node} on the control node to add it to herdr-core.`
        : null,
  }));
}

function agentsText(node: NodeAnswer): string {
  if (node.running_agents === null) return "—";
  const running = node.running_agents;
  return node.max_agents === null
    ? `${running} running`
    : `${running} of ${node.max_agents} running`;
}

/** A time as "08:00 today", "08:00 yesterday" or "1 Dec 08:00", in the browser's time zone. */
export function when(iso: string, now: Date): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const days = Math.round((day(now) - day(at)) / 86_400_000);
  if (days === 0) return `${time} today`;
  if (days === 1) return `${time} yesterday`;
  const month = at.toLocaleString("en-GB", { month: "short" });
  const year = at.getFullYear() === now.getFullYear() ? "" : ` ${at.getFullYear()}`;
  return `${at.getDate()} ${month}${year} ${time}`;
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}
