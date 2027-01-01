/**
 * The Board page's logic on the web (§3.4, §3.1 Level 2), without the page:
 * glyphs, badges and the filter, worded as the board mod
 * (`mods/board-view/board.js`, kept in step by `board-parity.test.ts`); the
 * lanes as the page shows them; the collapsed lanes the browser keeps; the
 * targets of a move; and the swipe between columns on phones.
 */
import type {
  Board,
  Card,
  CardState,
  Column,
  Lane,
  PrCheckState,
  Progress,
} from "@herdr-board/core";
import { issueBadge } from "@herdr-board/core/view-actions";

// ── Glyphs and badges ─────────────────────────────────────────────────────────

/** A card's glyph by its state (§3.1 Level 2). */
export const GLYPHS: Readonly<Record<CardState, string>> = {
  ready: "◌",
  working: "●",
  blocked: "⛔",
  review: "◐",
  merging: "⧗",
  deferred: "⏲",
  done: "✓",
  cancelled: "⊘",
};

/** What each glyph means, for screen readers and the hover title. */
export const STATE_NAMES: Readonly<Record<CardState, string>> = {
  ready: "ready",
  working: "an agent is working",
  blocked: "blocked",
  review: "waiting for review",
  merging: "approved, waiting for its pull request to merge",
  deferred: "deferred",
  done: "done",
  cancelled: "cancelled",
};

/** A badge's colour, as the mod's `theme()` keys name them. */
export type BadgeTone = "muted" | "blocked" | "accent" | "dim";

export interface Badge {
  text: string;
  tone: BadgeTone;
  /** What it means, for the hover title. */
  tip: string;
}

const RISK_TONES: Readonly<Record<string, BadgeTone>> = {
  low: "dim",
  med: "muted",
  high: "blocked",
};

/**
 * A card's badges (§3.1 Level 2): `node:<name>`, risk, `⏲ notBefore` while it
 * is ahead, `⏰ due` while the card isn't closed (red once passed), a warning
 * while the ticket's node can't take it (§7.3, `node_warning`) and a warning
 * without acceptance criteria (§5.2). Whether `notBefore` is ahead and `due`
 * passed is the engine's to say (`deferred`, `overdue`, D39).
 */
export function badges(card: Card, now: Date): Badge[] {
  const result: Badge[] = [];
  const closed = card.state === "done" || card.state === "cancelled";
  if (card.node !== null) {
    result.push({ text: `node:${card.node}`, tone: "muted", tip: `runs on ${card.node}` });
  }
  if (card.risk != null) {
    result.push({
      text: card.risk,
      tone: RISK_TONES[card.risk] ?? "muted",
      tip: `${card.risk} risk`,
    });
  }
  if (card.not_before !== null && !closed && card.deferred) {
    const when = shortDate(card.not_before, now);
    result.push({ text: `⏲ ${when}`, tone: "dim", tip: `not before ${when}` });
  }
  if (card.due !== null && !closed) {
    const when = shortDate(card.due, now);
    result.push({
      text: `⏰ ${when}`,
      tone: card.overdue ? "blocked" : "muted",
      tip: card.overdue ? `overdue since ${when}` : `due ${when}`,
    });
  }
  if (card.node_warning != null && !closed) {
    result.push({ text: "⚠ node", tone: "blocked", tip: card.node_warning });
  }
  if (card.no_criteria && !closed) {
    result.push({ text: "⚠", tone: "blocked", tip: "no acceptance criteria" });
  }
  return result;
}

/** A check rollup's glyph (§3.1 Level 2): `✓` passing, `✕` failing, `…` pending. */
export const CHECK_GLYPHS: Readonly<Record<PrCheckState, string>> = {
  passing: "✓",
  failing: "✕",
  pending: "…",
};

export interface PrBadge extends Badge {
  /** The pull request's address: the badge is a link to it. */
  url: string;
}

/**
 * A card's pull request badge (§3.1 Level 2, under `pr`): its number,
 * `draft`, `ready` or `merged` (or `closed`), its checks while open, and
 * `conflict` or `blocked` when it can't merge. Worded as the board mod's.
 */
export function prBadge(card: Card): PrBadge | null {
  const pr = card.pr;
  if (pr == null) return null;
  const open = pr.state === "draft" || pr.state === "ready";
  const parts: string[] = [`#${pr.number}`, pr.state];
  const tips: string[] = [`pull request #${pr.number}: ${pr.state}`];
  if (open && pr.checks !== null) {
    parts.push(CHECK_GLYPHS[pr.checks]);
    tips.push(`checks ${pr.checks}`);
  }
  const stuck = open && (pr.merge === "conflict" || pr.merge === "blocked");
  if (stuck) {
    parts.push(pr.merge);
    tips.push(pr.merge === "conflict" ? "a conflict with its base branch" : "blocked");
  }
  const tone: BadgeTone =
    pr.state === "merged"
      ? "accent"
      : pr.state === "closed"
        ? "dim"
        : stuck || pr.checks === "failing"
          ? "blocked"
          : "muted";
  return { text: parts.join(" "), tone, tip: `${tips.join(", ")} (click to open)`, url: pr.url };
}

/** A card's issue badge (§3.1 Level 2), in a linked project: marked while a field waits. */
export function cardIssueBadge(card: Card): (Badge & { url: string }) | null {
  const badge = issueBadge(card.issue);
  return (
    badge && {
      text: badge.text,
      tone: badge.conflict ? "blocked" : "muted",
      tip: badge.tip,
      url: badge.url,
    }
  );
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * A date or date-time, short: `14:30` today, `3 Dec` this year, `3 Dec 2027`
 * otherwise. Local time; the text as it is if it isn't a date.
 */
export function shortDate(text: string, now: Date): string {
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) return text;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(text);
  const day = dateOnly ? new Date(`${text}T00:00:00`) : date;
  const sameDay =
    day.getFullYear() === now.getFullYear() &&
    day.getMonth() === now.getMonth() &&
    day.getDate() === now.getDate();
  if (sameDay && !dateOnly) {
    return `${String(day.getHours()).padStart(2, "0")}:${String(day.getMinutes()).padStart(2, "0")}`;
  }
  const base = `${day.getDate()} ${MONTHS[day.getMonth()]}`;
  return day.getFullYear() === now.getFullYear() ? base : `${base} ${day.getFullYear()}`;
}

/** A lane's progress as text: `3/7`, or `–` with nothing counted. */
export function progressText(progress: Progress): string {
  return progress.total === 0 ? "–" : `${progress.done}/${progress.total}`;
}

/** A lane's progress bar's filled share, 0 to 1. */
export function progressFill(progress: Progress): number {
  return progress.total === 0 ? 0 : progress.done / progress.total;
}

// ── Filter ────────────────────────────────────────────────────────────────────

export interface Filter {
  /** Lower case; each must be in the key or the title. */
  words: string[];
  /** Each must be one of the card's labels. */
  labels: string[];
  /** The card's type must be one of them (any, when empty). */
  types: string[];
}

/** Parses the filter field: words, `label:<name>` and `type:<type>`, e.g. `pulse label:ui type:bug`. */
export function parseFilter(text: string): Filter {
  const filter: Filter = { words: [], labels: [], types: [] };
  for (const token of text.trim().split(/\s+/)) {
    if (token === "") continue;
    const match = /^(label|type):(.+)$/i.exec(token);
    const kind = match?.[1]?.toLowerCase();
    const value = match?.[2] ?? "";
    if (kind === "label") filter.labels.push(value.toLowerCase());
    else if (kind === "type") filter.types.push(value.toLowerCase());
    else filter.words.push(token.toLowerCase());
  }
  return filter;
}

export function isFilterEmpty(filter: Filter): boolean {
  return filter.words.length === 0 && filter.labels.length === 0 && filter.types.length === 0;
}

export function matchesFilter(card: Card, filter: Filter): boolean {
  if (filter.types.length > 0 && !filter.types.includes(card.type)) return false;
  const labels = card.labels.map((l) => l.toLowerCase());
  for (const label of filter.labels) if (!labels.includes(label)) return false;
  if (filter.words.length === 0) return true;
  const text = `${card.key} ${card.title}`.toLowerCase();
  return filter.words.every((word) => text.includes(word));
}

// ── Lanes ─────────────────────────────────────────────────────────────────────

/** The id of the "No parent" lane, for collapsing it (as the mod names it). */
export const NO_PARENT = "(no parent)";

export function laneId(lane: Lane): string {
  return lane.parent ?? NO_PARENT;
}

/** One lane as the page shows it. */
export interface LaneView {
  id: string;
  lane: Lane;
  collapsed: boolean;
  /** The cards that pass the filter, by column id; every column has an entry. */
  cells: Record<string, Card[]>;
  /** How many of them. */
  count: number;
}

export interface BoardView {
  /** The board's columns, each with its effective `collapsed`. */
  columns: Column[];
  /** The lanes shown: all, or those with a card passing the filter. */
  lanes: LaneView[];
  /** Every card on the board, filtered or not, by key. */
  cards: Map<string, Card>;
  /** Keys of the cards that depend on each key. */
  dependents: Map<string, string[]>;
  /** Cards passing the filter. */
  shown: number;
  /** Cards on the board. */
  total: number;
}

export interface BoardOptions {
  collapsedLanes?: ReadonlySet<string>;
  /** Columns the person toggled from the workflow's `collapsed`. */
  columnToggles?: ReadonlySet<string>;
  filter?: Filter;
}

/**
 * The board as the page shows it: columns keep the workflow's `collapsed`
 * unless toggled; with a filter, lanes without a matching card are left out.
 */
export function boardView(board: Board, options: BoardOptions = {}): BoardView {
  const collapsedLanes = options.collapsedLanes ?? new Set<string>();
  const toggles = options.columnToggles ?? new Set<string>();
  const filter = options.filter ?? parseFilter("");
  const filtering = !isFilterEmpty(filter);
  const columns = board.columns.map((c) => ({
    ...c,
    collapsed: toggles.has(c.id) ? !c.collapsed : c.collapsed,
  }));
  const cards = new Map<string, Card>();
  const dependents = new Map<string, string[]>();
  const lanes: LaneView[] = [];
  let shown = 0;
  for (const lane of board.lanes) {
    const cells: Record<string, Card[]> = {};
    let count = 0;
    for (const column of columns) {
      const all = lane.cells[column.id] ?? [];
      for (const card of all) {
        cards.set(card.key, card);
        for (const dep of card.depends_on) {
          const list = dependents.get(dep);
          if (list) list.push(card.key);
          else dependents.set(dep, [card.key]);
        }
      }
      const visible = filtering ? all.filter((card) => matchesFilter(card, filter)) : all;
      cells[column.id] = visible;
      count += visible.length;
    }
    if (filtering && count === 0) continue;
    shown += count;
    const id = laneId(lane);
    lanes.push({ id, lane, collapsed: collapsedLanes.has(id), cells, count });
  }
  return { columns, lanes, cards, dependents, shown, total: cards.size };
}

/** What to highlight while `key` is hovered (§3.1 Level 2). */
export function relation(
  view: BoardView,
  hovered: string | null,
  key: string,
): "dependency" | "dependent" | null {
  if (hovered === null || hovered === key) return null;
  if (view.cards.get(hovered)?.depends_on.includes(key)) return "dependency";
  if (view.dependents.get(hovered)?.includes(key)) return "dependent";
  return null;
}

// ── Collapsed lanes, kept by the browser ──────────────────────────────────────

/** The `localStorage` key of a project's collapsed lanes. */
export function collapsedKey(slug: string): string {
  return `herdr-board.collapsed-lanes:${slug}`;
}

/** The collapsed lanes in a stored value: a JSON list of lane ids; anything else reads as none. */
export function readCollapsed(stored: string | null): Set<string> {
  if (stored === null) return new Set();
  try {
    const value: unknown = JSON.parse(stored);
    return new Set(Array.isArray(value) ? value.filter((id) => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

/** The set with `id` added or taken out. */
export function toggled<T>(set: ReadonlySet<T>, id: T): Set<T> {
  const next = new Set(set);
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

// ── Moves ─────────────────────────────────────────────────────────────────────

/** Why a transition is or isn't allowed (§13.3). */
export interface Reason {
  code: string;
  message: string;
}

/** One target of `GET /v1/tickets/:key/transitions`. */
export interface TargetCheck {
  to: string;
  allowed: boolean;
  reasons?: Reason[];
}

/** The targets of `GET /v1/tickets/:key/transitions`, by state id, in workflow order. */
export function parseTargets(value: unknown): Map<string, TargetCheck> {
  const targets = new Map<string, TargetCheck>();
  const list = (value as { transitions?: unknown } | null)?.transitions;
  if (!Array.isArray(list)) return targets;
  for (const item of list as { to?: unknown; allowed?: unknown; reasons?: unknown }[]) {
    if (typeof item?.to !== "string") continue;
    targets.set(item.to, {
      to: item.to,
      allowed: item.allowed === true,
      ...(Array.isArray(item.reasons) ? { reasons: item.reasons as Reason[] } : {}),
    });
  }
  return targets;
}

/**
 * How a column looks while a card is dragged: its own column (`origin`),
 * one the engine allows now (`allowed`), one it doesn't (`invalid`, dimmed),
 * or `unknown` while the targets load.
 */
export type TargetState = "origin" | "allowed" | "invalid" | "unknown";

export function targetState(
  targets: ReadonlyMap<string, TargetCheck> | null,
  from: string,
  column: string,
): TargetState {
  if (column === from) return "origin";
  if (targets === null) return "unknown";
  return targets.get(column)?.allowed === true ? "allowed" : "invalid";
}

/** A state's name: its column's name, or its id, as words, for a state not on the board. */
export function stateName(columns: readonly Column[], id: string): string {
  const name = columns.find((c) => c.id === id)?.name;
  if (name !== undefined) return name;
  const words = id.replaceAll("_", " ");
  return `${words[0]?.toUpperCase() ?? ""}${words.slice(1)}`;
}

/** The targets **Move to…** offers (§3.4): only the allowed ones, in workflow order. */
export function allowedTargets(
  targets: ReadonlyMap<string, TargetCheck>,
  columns: readonly Column[],
): { id: string; name: string }[] {
  return [...targets.values()]
    .filter((t) => t.allowed)
    .map((t) => ({ id: t.to, name: stateName(columns, t.to) }));
}

// ── Swiping on phones ─────────────────────────────────────────────────────────

/** How far, in px, a swipe must go sideways to change the column. */
export const SWIPE_MIN = 50;

/**
 * The column a swipe from `start` to `end` leads to, from the column at
 * `index` of `count`: the next one for a swipe to the left, the one before
 * for a swipe to the right, `index` when the swipe is short or mostly
 * up and down.
 */
export function swipeTarget(
  start: { x: number; y: number },
  end: { x: number; y: number },
  index: number,
  count: number,
): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  if (Math.abs(dx) < SWIPE_MIN || Math.abs(dx) < Math.abs(dy) * 1.5) return index;
  const next = dx < 0 ? index + 1 : index - 1;
  return Math.max(0, Math.min(count - 1, next));
}
