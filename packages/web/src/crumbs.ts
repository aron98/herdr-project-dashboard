/**
 * The breadcrumb every web board page shows (§3.4): where the page sits, as
 * Home › Project, then › Workflow, › Draft, › Ticket (› its tab) or
 * › Ticket › Agent, or › Chat (› chat (› Agent)); Home › Settings. Every part but the last is a link; the last is the page
 * itself and gives the tab its title. Pure, so it can be tested without a
 * browser (`breadcrumb.tsx` draws it).
 */
import { TAB_NAMES } from "@herdr-board/core/ticket-dialog";
import { NEW_SCHEDULE } from "@herdr-board/core/view-actions";
import {
  agentPath,
  boardPath,
  chatPagePath,
  draftPath,
  homePath,
  NEW_PROJECT_PATH,
  newTicketPagePath,
  projectSettingsPath,
  type Route,
  SETTINGS_PATH,
  schedulesPagePath,
  ticketPath,
  workflowPath,
} from "./routes.ts";

export interface Crumb {
  label: string;
  /** Where the part leads; `null` for the current page, the last part. */
  href: string | null;
  /** The project part, which also opens the project switcher. */
  project?: string;
}

/**
 * What a page learns once it has loaded and its address doesn't say: the
 * project of a ticket or draft, the ticket or chat of an agent's run, a
 * chat's title.
 */
export interface CrumbFacts {
  project?: string | null;
  ticket?: string | null;
  chat?: { id: string; title: string } | null;
}

/**
 * Which page a page's facts belong to: a ticket, draft, chat or agent's run, the
 * same across a ticket's tabs. The shell keeps facts by it, so a page that
 * left can't change, or clear, what another page's breadcrumb shows.
 */
export function factsKey(route: Route): string | null {
  switch (route.page) {
    case "ticket":
      return `ticket:${route.key}`;
    case "draft":
      return `draft:${route.id}`;
    case "agent":
      return `agent:${route.run}`;
    case "chat":
      return route.id === null ? null : `chat:${route.project}:${route.id}`;
    default:
      return null;
  }
}

/**
 * `known` with what a page has just reported: a fact once learned stays (a
 * ticket's project doesn't change, and a run's ticket only gets attached),
 * so a page reloading its data doesn't make a part blink away.
 */
export function addFacts(known: CrumbFacts, reported: CrumbFacts): CrumbFacts {
  return {
    project: reported.project ?? known.project ?? null,
    ticket: reported.ticket ?? known.ticket ?? null,
    chat: reported.chat ?? known.chat ?? null,
  };
}

/** The tab title for Home, and the end of every other page's title. */
export const BASE_TITLE = "Herdr Board";

/** The breadcrumb of the page at `route`; parts not yet known are left out. */
export function crumbsFor(route: Route, facts: CrumbFacts = {}): Crumb[] {
  const home: Crumb = { label: "Home", href: homePath() };
  const project = (slug: string, href: string | null = boardPath(slug)): Crumb => ({
    label: slug,
    href,
    project: slug,
  });
  const known = facts.project ? [project(facts.project)] : [];
  let trail: Crumb[];
  switch (route.page) {
    case "home":
      // Home with its inbox filtered to a project.
      trail =
        route.project === null ? [home] : [home, project(route.project, homePath(route.project))];
      break;
    case "board":
      trail = [home, project(route.project)];
      break;
    case "workflow":
      trail = [
        home,
        project(route.project),
        { label: "Workflow", href: workflowPath(route.project) },
      ];
      break;
    case "ticket": {
      const tab = route.tab ?? "details";
      trail = [home, ...known, { label: route.key, href: ticketPath(route.key) }];
      // The Details tab is the ticket's own address: no part of its own.
      if (tab !== "details")
        trail.push({ label: TAB_NAMES[tab], href: ticketPath(route.key, tab) });
      break;
    }
    case "draft":
      trail = [home, ...known, { label: "Draft", href: draftPath(route.id) }];
      break;
    case "agent":
      trail = [
        home,
        ...known,
        ...(facts.ticket ? [{ label: facts.ticket, href: ticketPath(facts.ticket, "runs") }] : []),
        ...(facts.project && facts.chat
          ? [
              { label: "Chat", href: chatPagePath(facts.project) },
              { label: facts.chat.title, href: chatPagePath(facts.project, facts.chat.id) },
            ]
          : []),
        { label: "Agent", href: agentPath(route.run) },
      ];
      break;
    case "chat":
      trail = [home, project(route.project), { label: "Chat", href: chatPagePath(route.project) }];
      if (route.id !== null && facts.chat) {
        trail.push({ label: facts.chat.title, href: chatPagePath(route.project, route.id) });
      }
      break;
    case "project-settings":
      trail = [
        home,
        project(route.project),
        { label: "Settings", href: projectSettingsPath(route.project) },
      ];
      break;
    case "schedules":
      trail = [
        home,
        project(route.project),
        { label: "Schedules", href: schedulesPagePath(route.project) },
      ];
      if (route.id !== null) {
        trail.push({
          label: route.id === NEW_SCHEDULE ? "New schedule" : route.id,
          href: schedulesPagePath(route.project, route.id),
        });
      }
      break;
    case "new-ticket":
      trail = [
        home,
        project(route.project),
        { label: "New ticket", href: newTicketPagePath(route.project) },
      ];
      break;
    case "new-project":
      trail = [home, { label: "New project", href: NEW_PROJECT_PATH }];
      break;
    case "settings":
      trail = [home, { label: "Settings", href: SETTINGS_PATH }];
      break;
    case "unknown":
      trail = [home, { label: "Not here yet", href: route.path }];
      break;
  }
  const last = trail.length - 1;
  return trail.map((crumb, i) => (i === last ? { ...crumb, href: null } : crumb));
}

/** The tab title the breadcrumb gives: its parts after Home, last first. */
export function crumbTitle(crumbs: readonly Crumb[]): string {
  const parts = crumbs.slice(1).map((crumb) => crumb.label);
  return [...parts.reverse(), BASE_TITLE].join(" · ");
}

/**
 * Where the project switcher goes for `project`: the same page of the other
 * project where there is one (its board, workflow, settings, schedules, chat or filtered inbox), its
 * board otherwise.
 */
export function switchTo(route: Route, project: string): string {
  if (route.page === "home") return homePath(project);
  if (route.page === "workflow") return workflowPath(project);
  if (route.page === "project-settings") return projectSettingsPath(project);
  if (route.page === "schedules") return schedulesPagePath(project);
  if (route.page === "chat") return chatPagePath(project);
  return boardPath(project);
}

/** The phone's breadcrumb: the last two parts shown, the rest under an overflow. */
export function splitForPhone(crumbs: readonly Crumb[]): { hidden: Crumb[]; shown: Crumb[] } {
  const cut = Math.max(0, crumbs.length - 2);
  return { hidden: crumbs.slice(0, cut), shown: crumbs.slice(cut) };
}

/** The projects a switcher offers whose slug contains `query`, ignoring case. */
export function matchProjects(projects: readonly string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  return q === "" ? [...projects] : projects.filter((slug) => slug.toLowerCase().includes(q));
}
