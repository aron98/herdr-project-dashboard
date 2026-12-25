/**
 * Seeded generators of tickets and schedules for property tests. Hand-rolled
 * so the core needs no test-only dependency; a failing seed is reported and
 * can be replayed.
 */
import {
  AGENT_POLICIES,
  FROM_OUTSIDE,
  RISKS,
  type Schedule,
  TICKET_TYPES,
  type Ticket,
  type TicketType,
} from "../model/index.ts";

export class Random {
  private state: number;
  constructor(readonly seed: number) {
    this.state = seed >>> 0 || 1;
  }
  /** Mulberry32. */
  next(): number {
    this.state = (this.state + 0x6d2b79f5) >>> 0;
    let t = this.state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }
  int(min: number, max: number): number {
    return min + Math.floor(this.next() * (max - min + 1));
  }
  bool(p = 0.5): boolean {
    return this.next() < p;
  }
  pick<T>(items: readonly T[]): T {
    return items[this.int(0, items.length - 1)] as T;
  }
  many<T>(min: number, max: number, make: () => T): T[] {
    return Array.from({ length: this.int(min, max) }, make);
  }
}

/** Pieces that trip YAML up: indicators, look-alike values, quotes, escapes. */
const TRICKY = [
  "a",
  "Ticket",
  "ü",
  "→",
  "🐑",
  ":",
  ": ",
  " #",
  "#",
  "- ",
  "---",
  "...",
  "'",
  '"',
  "\\",
  "{{date}}",
  "[x]",
  "{a: b}",
  "*",
  "&a",
  "!tag",
  "%",
  "@",
  "`",
  "|",
  ">",
  "?",
  ",",
  "yes",
  "no",
  "true",
  "null",
  "~",
  "123",
  "0x1F",
  "1e3",
  ".inf",
  "2026-12-05",
  " ",
  "  ",
  "\t",
  "\n",
  "\n\n",
  "\u0007",
  " ",
];

export function trickyString(r: Random, min = 0, max = 8): string {
  return r.many(min, max, () => r.pick(TRICKY)).join("");
}

/** A string that isn't blank; it may start or end with whitespace (the schemas don't trim). */
export function title(r: Random): string {
  const s = trickyString(r, 1, 8);
  return s.trim() === "" ? `${s}Title` : s;
}

const PREFIXES = ["DASH", "A", "X9", "WEB"];

export function key(r: Random, prefix = r.pick(PREFIXES)): string {
  return `${prefix}-${r.int(1, 5000)}`;
}

function id(r: Random): string {
  return r.pick(["todo", "refined", "in_progress", "weekly-deps", "gpu-box", "a", "0x", "1"]);
}

function date(r: Random): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${r.int(2000, 2099)}-${pad(r.int(1, 12))}-${pad(r.int(1, 28))}`;
}

function dateTime(r: Random): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const offset = r.pick(["Z", "+02:00", "-05:30"]);
  return `${date(r)}T${pad(r.int(0, 23))}:${pad(r.int(0, 59))}:${pad(r.int(0, 59))}${offset}`;
}

function distinct<T>(items: T[]): T[] {
  return [...new Set(items)];
}

function label(r: Random): string {
  return r.bool(0.3) ? `node:${id(r)}` : title(r);
}

/** Any YAML-safe value: what an unknown field might hold. */
function anyValue(r: Random, depth = 0): unknown {
  const kind = r.int(0, depth > 2 ? 4 : 6);
  switch (kind) {
    case 0:
      return trickyString(r);
    case 1:
      return r.int(-1000, 1000);
    case 2:
      return r.bool();
    case 3:
      return null;
    case 4:
      return r.int(-1000, 1000) / 8;
    case 5:
      return r.many(0, 3, () => anyValue(r, depth + 1));
    default:
      return Object.fromEntries(r.many(0, 3, () => [fieldName(r), anyValue(r, depth + 1)]));
  }
}

function fieldName(r: Random): string {
  return r.pick(["estimate", "x-team", "notes", "Owner", "a b", "1", "über", "x_y"]);
}

/** Unknown fields whose names don't clash with the model's fields. */
function unknownFields(r: Random): Record<string, unknown> {
  return Object.fromEntries(r.many(0, 3, () => [fieldName(r), anyValue(r)]));
}

const BODY_LINES = [
  "",
  "## Description",
  "## Acceptance criteria",
  "- [ ] One row per project",
  "- [x] Done already",
  "---",
  "```",
  "key: value",
  "  indented",
  "\r",
];

export function body(r: Random): string {
  if (r.bool(0.1)) return "";
  const lines = r.many(0, 8, () => (r.bool(0.7) ? r.pick(BODY_LINES) : trickyString(r)));
  return lines.join("\n") + (r.bool(0.8) ? "\n" : "");
}

/** Optional ticket fields shared with schedule templates. */
function ticketFields(r: Random, type: TicketType, self?: string): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (type !== "epic" && r.bool()) fields.parent = r.bool(0.1) ? null : otherKey(r, self);
  if (r.bool()) fields.depends_on = distinct(r.many(0, 3, () => otherKey(r, self)));
  if (r.bool()) fields.labels = distinct(r.many(0, 4, () => label(r)));
  if (r.bool()) fields.priority = r.int(1, 4);
  if (r.bool()) fields.risk = r.bool(0.2) ? null : r.pick(RISKS);
  if (r.bool()) fields.agent = r.pick(AGENT_POLICIES);
  if (r.bool()) fields.not_before = r.bool(0.2) ? null : r.bool() ? date(r) : dateTime(r);
  if (r.bool()) fields.due = r.bool(0.2) ? null : r.bool() ? date(r) : dateTime(r);
  if (r.bool(0.2)) {
    fields.external = r.bool(0.5)
      ? null
      : {
          adapter: "github",
          repo: "octo/repo",
          number: r.int(1, 999),
          ...(r.bool() ? { url: "https://github.com/octo/repo/issues/1" } : {}),
        };
  }
  return fields;
}

function otherKey(r: Random, self: string | undefined): string {
  const k = key(r);
  return k === self ? `${k}0` : k;
}

/** Puts the fields in a random order, to show that order doesn't matter. */
function shuffle(r: Random, fields: Record<string, unknown>): Record<string, unknown> {
  const entries = Object.entries(fields);
  for (let i = entries.length - 1; i > 0; i--) {
    const j = r.int(0, i);
    [entries[i], entries[j]] = [entries[j] as [string, unknown], entries[i] as [string, unknown]];
  }
  return Object.fromEntries(entries);
}

/** A ticket's `permissions` (§5.2): bare names and entries with who asked, each set once. */
function permissionRequests(r: Random): unknown[] {
  const sets = [...new Set(Array.from({ length: r.int(1, 3) }, () => r.pick(SET_NAMES)))];
  return sets.map((set) => {
    if (r.bool(0.3)) return set;
    const by = r.pick(["human", "schedule:weekly-deps", "agent:r_0123456789ab"]);
    return r.bool() ? { set, by, reason: title(r) } : { set, by };
  });
}

const SET_NAMES = ["registries", "mail", "gpu-2", "push"] as const;

export function ticket(r: Random): Ticket {
  const type = r.pick(TICKET_TYPES);
  const k = key(r);
  const fields: Record<string, unknown> = {
    ...unknownFields(r),
    key: k,
    type,
    title: title(r),
    status: id(r),
    ...ticketFields(r, type, k),
    created: dateTime(r),
    updated: dateTime(r),
  };
  if (r.bool(0.2)) fields.schedule = id(r);
  if (r.bool(0.2)) fields.discovered_from = otherKey(r, k);
  if (r.bool(0.3)) fields.permissions = permissionRequests(r);
  if (r.bool(0.2)) fields.from_outside = r.pick(FROM_OUTSIDE);
  return { ...shuffle(r, fields), body: body(r) } as Ticket;
}

export function schedule(r: Random): Schedule {
  const type = r.pick(TICKET_TYPES);
  const fields: Record<string, unknown> = {
    ...unknownFields(r),
    id: id(r),
    cron: r.pick(["0 6 * * 1", "*/5 * * * *", "@daily", "0 0 1 1 * *"]),
    spawn_into: id(r),
    template: shuffle(r, { ...unknownFields(r), type, title: title(r), ...ticketFields(r, type) }),
  };
  if (r.bool()) fields.timezone = r.pick(["Europe/Berlin", "UTC", "America/New_York"]);
  if (r.bool()) fields.enabled = r.bool();
  if (r.bool()) fields.skip_if_open = r.bool();
  return { ...shuffle(r, fields), body: body(r) } as Schedule;
}
