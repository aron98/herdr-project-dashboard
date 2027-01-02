/** Paths in the data folder (§5.1). */
import { join } from "node:path";

/** Folder names and files of the data folder, relative to its root. */
export const RUNTIME_DIR = "runtime";
export const PROJECTS_DIR = "projects";
export const LOCK_FILE = "engine.lock";
export const GITIGNORE = ".gitignore";
/** The highest ticket number of each deleted project's key prefix (§5.2); committed. */
export const RETIRED_KEYS_FILE = "retired-keys.json";
/** The data format's version, an integer (§4.6). */
export const DATA_FORMAT_FILE = "data-format";
/** Run records (§7), one JSON object per line. */
export const RUNS_FILE = "runs.jsonl";
/** Inbox notices and dismissals (§11). */
export const INBOX_FILE = "inbox.json";
/** When each ticket entered its state, as the engine recorded it (§11). */
export const ENTERED_FILE = "entered.json";
/** Each ticket's pull request as the engine last saw it (§8.5). */
export const PRS_FILE = "prs.json";
/** Accounts marked unavailable after a usage limit (§7.11). */
export const ACCOUNTS_FILE = "accounts.json";
/** The elevations the person approved, until their run starts (§7.12). */
export const GRANTS_FILE = "grants.json";
/** The projects' chats (§9.3), a folder per project. */
export const CHATS_DIR = "chats";
/** The pause of everything and of single projects (§7.1). */
export const PAUSES_FILE = "paused.json";
/** Deleted projects that still have something on their nodes (§7.1). */
export const REMOVALS_FILE = "removals.json";
/** What the scheduler last did for each schedule (§10). */
export const SCHEDULE_RUNS_FILE = "schedules.json";
/** The line `.gitignore` must contain so `runtime/` is never committed. */
export const GITIGNORE_RUNTIME = "runtime/";
/** The line that keeps half-written temporary files (`atomic.ts`) out of commits. */
export const GITIGNORE_TEMP = ".*.board-tmp";
/** Editors' swap and backup files (Vim, Emacs and others): never committed nor reloaded. */
export const EDITOR_FILES: readonly string[] = [".*.sw?", "*~", ".#*", "#*#"];

/** Whether a file name is an editor's swap or backup file ({@link EDITOR_FILES}). */
export function isEditorFile(name: string): boolean {
  return (
    /^\..*\.sw.$/.test(name) || name.endsWith("~") || name.startsWith(".#") || /^#.*#$/.test(name)
  );
}

/**
 * The lines the engine keeps in `.gitignore`, each with the spellings that
 * already mean the same and so aren't added again.
 */
export const GITIGNORE_LINES: readonly { line: string; same: readonly string[] }[] = [
  { line: GITIGNORE_RUNTIME, same: ["runtime/", "/runtime/", "runtime", "/runtime"] },
  { line: GITIGNORE_TEMP, same: [GITIGNORE_TEMP] },
  ...EDITOR_FILES.map((line) => ({ line, same: [line] })),
];

/** The copy of `config.toml` kept for its history (§12.5); the engine never reads it. */
export const CONFIG_COPY = "config/config.toml";

/** Files inside a project's folder. */
export const PROJECT_FILE = "project.toml";
export const WORKFLOW_FILE = "workflow.toml";
/** The project's key counter: the highest ticket number assigned so far (§5.2). */
export const KEY_COUNTER_FILE = "key-counter";
export const TICKETS_DIR = "tickets";
export const REVIEWS_DIR = "reviews";
export const SCHEDULES_DIR = "schedules";
export const DRAFTS_DIR = "drafts";

/** Paths in one data folder. */
export class DataFolder {
  constructor(readonly root: string) {}

  get runtime(): string {
    return join(this.root, RUNTIME_DIR);
  }
  get lock(): string {
    return join(this.root, RUNTIME_DIR, LOCK_FILE);
  }
  get runs(): string {
    return join(this.root, RUNTIME_DIR, RUNS_FILE);
  }
  get inbox(): string {
    return join(this.root, RUNTIME_DIR, INBOX_FILE);
  }
  get entered(): string {
    return join(this.root, RUNTIME_DIR, ENTERED_FILE);
  }
  get prs(): string {
    return join(this.root, RUNTIME_DIR, PRS_FILE);
  }
  get accounts(): string {
    return join(this.root, RUNTIME_DIR, ACCOUNTS_FILE);
  }
  get grants(): string {
    return join(this.root, RUNTIME_DIR, GRANTS_FILE);
  }
  get chats(): string {
    return join(this.root, RUNTIME_DIR, CHATS_DIR);
  }
  get pauses(): string {
    return join(this.root, RUNTIME_DIR, PAUSES_FILE);
  }
  get removals(): string {
    return join(this.root, RUNTIME_DIR, REMOVALS_FILE);
  }
  get retiredKeys(): string {
    return join(this.root, RETIRED_KEYS_FILE);
  }
  get scheduleRuns(): string {
    return join(this.root, RUNTIME_DIR, SCHEDULE_RUNS_FILE);
  }
  get dataFormat(): string {
    return join(this.root, DATA_FORMAT_FILE);
  }
  get gitignore(): string {
    return join(this.root, GITIGNORE);
  }
  get configCopy(): string {
    return join(this.root, CONFIG_COPY);
  }
  get projects(): string {
    return join(this.root, PROJECTS_DIR);
  }
  project(slug: string): string {
    return join(this.root, PROJECTS_DIR, slug);
  }
  projectFile(slug: string): string {
    return join(this.project(slug), PROJECT_FILE);
  }
  workflowFile(slug: string): string {
    return join(this.project(slug), WORKFLOW_FILE);
  }
  keyCounter(slug: string): string {
    return join(this.project(slug), KEY_COUNTER_FILE);
  }
  tickets(slug: string): string {
    return join(this.project(slug), TICKETS_DIR);
  }
  ticket(slug: string, key: string): string {
    return join(this.tickets(slug), `${key}.md`);
  }
  reviews(slug: string): string {
    return join(this.project(slug), REVIEWS_DIR);
  }
  /** One ticket's review rounds, `reviews/<KEY>/` (§5.4). */
  ticketReviews(slug: string, key: string): string {
    return join(this.reviews(slug), key);
  }
  /** One review round, `reviews/<KEY>/round-<n>.json` (§5.4). */
  review(slug: string, key: string, round: number): string {
    return join(this.ticketReviews(slug, key), `round-${round}.json`);
  }
  /** One human decision, `reviews/<KEY>/decision-<n>.json` (§5.4, §8.4). */
  decision(slug: string, key: string, number: number): string {
    return join(this.ticketReviews(slug, key), `decision-${number}.json`);
  }
  /** One fix request from the pull request, `reviews/<KEY>/fix-<n>.json` (§5.4, §8.5). */
  fix(slug: string, key: string, number: number): string {
    return join(this.ticketReviews(slug, key), `fix-${number}.json`);
  }
  drafts(slug: string): string {
    return join(this.project(slug), DRAFTS_DIR);
  }
  /** A draft, `drafts/<id>.json` (§9.1). */
  draft(slug: string, id: string): string {
    return join(this.drafts(slug), `${id}.json`);
  }
  schedules(slug: string): string {
    return join(this.project(slug), SCHEDULES_DIR);
  }
  schedule(slug: string, id: string): string {
    return join(this.schedules(slug), `${id}.md`);
  }
}
