/** Paths in the data folder (§5.1). */
import { join } from "node:path";

/** Folder names and files of the data folder, relative to its root. */
export const RUNTIME_DIR = "runtime";
export const PROJECTS_DIR = "projects";
export const LOCK_FILE = "engine.lock";
export const GITIGNORE = ".gitignore";
/** Run records (§7), one JSON object per line. */
export const RUNS_FILE = "runs.jsonl";
/** Inbox notices and dismissals (§11). */
export const INBOX_FILE = "inbox.json";
/** The line `.gitignore` must contain so `runtime/` is never committed. */
export const GITIGNORE_RUNTIME = "runtime/";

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
  get gitignore(): string {
    return join(this.root, GITIGNORE);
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
  drafts(slug: string): string {
    return join(this.project(slug), DRAFTS_DIR);
  }
  schedules(slug: string): string {
    return join(this.project(slug), SCHEDULES_DIR);
  }
  schedule(slug: string, id: string): string {
    return join(this.schedules(slug), `${id}.md`);
  }
}
