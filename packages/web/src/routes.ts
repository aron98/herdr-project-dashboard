/**
 * The web board's addresses (§3.4). The engine answers every app path with
 * the page (§13.3), so each address can be reloaded or shared. Pages other
 * than Home come with their own issues; their addresses are fixed here so
 * Home can link to them.
 */

/** The ticket dialog's tabs (§3.1), each with its own address. */
export const TICKET_TABS = ["details", "dependencies", "review", "runs", "history"] as const;
export type TicketTab = (typeof TICKET_TABS)[number];

export type Route =
  | { page: "home"; project: string | null }
  | { page: "board"; project: string }
  | { page: "ticket"; key: string; tab: TicketTab | null }
  | { page: "draft"; id: string }
  | { page: "agent"; run: string }
  | { page: "workflow"; project: string }
  | { page: "settings" }
  | { page: "project-settings"; project: string }
  /** `id`: the schedule open in the editor, `NEW_SCHEDULE` for a new one. */
  | { page: "schedules"; project: string; id: string | null }
  /** `id`: the chat shown; `null` for the open one, else the newest. */
  | { page: "chat"; project: string; id: string | null }
  | { page: "new-ticket"; project: string }
  | { page: "new-project" }
  | { page: "unknown"; path: string };

/** Home, its inbox filtered to a project when one is given. */
export function homePath(project: string | null = null): string {
  return project === null ? "/" : `/?project=${encodeURIComponent(project)}`;
}

export function boardPath(project: string): string {
  return `/projects/${encodeURIComponent(project)}`;
}

export function workflowPath(project: string): string {
  return `/projects/${encodeURIComponent(project)}/workflow`;
}

export function ticketPath(key: string, tab: TicketTab | null = null): string {
  const path = `/tickets/${encodeURIComponent(key)}`;
  return tab === null || tab === "details" ? path : `${path}?tab=${tab}`;
}

export function draftPath(id: string): string {
  return `/drafts/${encodeURIComponent(id)}`;
}

export function agentPath(run: string): string {
  return `/runs/${encodeURIComponent(run)}/agent`;
}

export const SETTINGS_PATH = "/settings";

/** The Settings page at its Accounts section (§3.1, §3.4). */
export const ACCOUNTS_SECTION_PATH = `${SETTINGS_PATH}#accounts`;

/** The Issue sync section's place on a project's settings page. */
export const SYNC_SECTION = "sync";

/** A project's settings at its Issue sync section, where a `sync_failed` item opens (§3.1). */
export function syncSectionPath(project: string): string {
  return `${projectSettingsPath(project)}#${SYNC_SECTION}`;
}

export function projectSettingsPath(project: string): string {
  return `/projects/${encodeURIComponent(project)}/settings`;
}

/** The Schedules page, with a schedule (or `NEW_SCHEDULE`) open in the editor when one is given. */
export function schedulesPagePath(project: string, id: string | null = null): string {
  const path = `/projects/${encodeURIComponent(project)}/schedules`;
  return id === null ? path : `${path}?id=${encodeURIComponent(id)}`;
}

/** The Chat page: the chat given, or else the open one or the newest (§3.4). */
export function chatPagePath(project: string, id: string | null = null): string {
  const path = `/projects/${encodeURIComponent(project)}/chat`;
  return id === null ? path : `${path}?id=${encodeURIComponent(id)}`;
}

export function newTicketPagePath(project: string): string {
  return `/projects/${encodeURIComponent(project)}/tickets/new`;
}

export const NEW_PROJECT_PATH = "/new-project";

/** The page an address shows. */
export function parseRoute(pathname: string, search: string): Route {
  const query = new URLSearchParams(search);
  const parts = pathname
    .split("/")
    .filter((part) => part !== "")
    .map(decode);
  const [first, second, third, fourth] = parts;
  if (parts.length === 0) return { page: "home", project: query.get("project") || null };
  if (first === "projects" && second !== undefined) {
    if (parts.length === 2) return { page: "board", project: second };
    if (parts.length === 3 && third === "workflow") return { page: "workflow", project: second };
    if (parts.length === 3 && third === "settings") {
      return { page: "project-settings", project: second };
    }
    if (parts.length === 3 && third === "schedules") {
      return { page: "schedules", project: second, id: query.get("id") || null };
    }
    if (parts.length === 3 && third === "chat") {
      return { page: "chat", project: second, id: query.get("id") || null };
    }
    if (parts.length === 4 && third === "tickets" && fourth === "new") {
      return { page: "new-ticket", project: second };
    }
  }
  if (first === "tickets" && second !== undefined && parts.length === 2) {
    const tab = query.get("tab");
    return { page: "ticket", key: second, tab: isTicketTab(tab) ? tab : null };
  }
  if (first === "drafts" && second !== undefined && parts.length === 2) {
    return { page: "draft", id: second };
  }
  if (first === "runs" && second !== undefined && parts.length === 3 && third === "agent") {
    return { page: "agent", run: second };
  }
  if (first === "new-project" && parts.length === 1) return { page: "new-project" };
  if (first === "settings" && parts.length === 1) return { page: "settings" };
  return { page: "unknown", path: pathname };
}

function isTicketTab(tab: string | null): tab is TicketTab {
  return (TICKET_TABS as readonly (string | null)[]).includes(tab);
}

function decode(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}
