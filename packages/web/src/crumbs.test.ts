import { describe, expect, test } from "bun:test";
import {
  addFacts,
  type Crumb,
  crumbsFor,
  crumbTitle,
  factsKey,
  matchProjects,
  splitForPhone,
  switchTo,
} from "./crumbs.ts";
import { parseRoute, type Route } from "./routes.ts";

function route(href: string): Route {
  const url = new URL(href, "http://board");
  return parseRoute(url.pathname, url.search);
}

/** The parts as `label -> href`, the current one as `label` alone. */
function parts(crumbs: Crumb[]): string[] {
  return crumbs.map((c) => (c.href === null ? c.label : `${c.label} -> ${c.href}`));
}

describe("crumbsFor", () => {
  test("Home is a single part, the current page", () => {
    expect(parts(crumbsFor(route("/")))).toEqual(["Home"]);
  });

  test("Home filtered to a project shows the project", () => {
    const crumbs = crumbsFor(route("/?project=dash"));
    expect(parts(crumbs)).toEqual(["Home -> /", "dash"]);
    expect(crumbs[1]?.project).toBe("dash");
  });

  test("a board: Home › Project", () => {
    const crumbs = crumbsFor(route("/projects/dash"));
    expect(parts(crumbs)).toEqual(["Home -> /", "dash"]);
    expect(crumbs[1]?.project).toBe("dash");
  });

  test("a workflow: Home › Project › Workflow", () => {
    expect(parts(crumbsFor(route("/projects/dash/workflow")))).toEqual([
      "Home -> /",
      "dash -> /projects/dash",
      "Workflow",
    ]);
  });

  test("schedules, a new ticket and a new project", () => {
    const board = ["Home -> /", "dash -> /projects/dash"];
    expect(parts(crumbsFor(route("/projects/dash/schedules")))).toEqual([...board, "Schedules"]);
    expect(parts(crumbsFor(route("/projects/dash/schedules?id=~new")))).toEqual([
      ...board,
      "Schedules -> /projects/dash/schedules",
      "New schedule",
    ]);
    expect(parts(crumbsFor(route("/projects/dash/tickets/new")))).toEqual([...board, "New ticket"]);
    expect(parts(crumbsFor(route("/new-project")))).toEqual(["Home -> /", "New project"]);
    // The switcher keeps the page, but not a schedule the other project may not have.
    expect(switchTo(route("/projects/dash/schedules?id=weekly"), "other")).toBe(
      "/projects/other/schedules",
    );
  });

  test("a ticket: Home › Project › Ticket, and its tab past Details", () => {
    expect(parts(crumbsFor(route("/tickets/DASH-1"), { project: "dash" }))).toEqual([
      "Home -> /",
      "dash -> /projects/dash",
      "DASH-1",
    ]);
    expect(parts(crumbsFor(route("/tickets/DASH-1?tab=review"), { project: "dash" }))).toEqual([
      "Home -> /",
      "dash -> /projects/dash",
      "DASH-1 -> /tickets/DASH-1",
      "Review",
    ]);
  });

  test("a ticket whose project isn't loaded yet leaves the project out", () => {
    expect(parts(crumbsFor(route("/tickets/DASH-1")))).toEqual(["Home -> /", "DASH-1"]);
  });

  test("an agent: Home › Project › Ticket › Agent, the ticket on its Runs tab", () => {
    expect(
      parts(crumbsFor(route("/runs/r1/agent"), { project: "dash", ticket: "DASH-1" })),
    ).toEqual([
      "Home -> /",
      "dash -> /projects/dash",
      "DASH-1 -> /tickets/DASH-1?tab=runs",
      "Agent",
    ]);
    expect(parts(crumbsFor(route("/runs/r1/agent")))).toEqual(["Home -> /", "Agent"]);
  });

  test("a chat: Home › Project › Chat, and its title once one is shown and loaded", () => {
    const board = ["Home -> /", "dash -> /projects/dash"];
    const chat = { id: "c_1", title: "Plans" };
    expect(parts(crumbsFor(route("/projects/dash/chat")))).toEqual([...board, "Chat"]);
    const one = route("/projects/dash/chat?id=c_1");
    expect(parts(crumbsFor(one))).toEqual([...board, "Chat"]);
    expect(parts(crumbsFor(one, { chat }))).toEqual([
      ...board,
      "Chat -> /projects/dash/chat",
      "Plans",
    ]);
    // The switcher keeps the page, not the chat, which the other project doesn't have.
    expect(switchTo(one, "other")).toBe("/projects/other/chat");
    // A renamed chat's title follows.
    expect(addFacts({ chat }, { chat: { ...chat, title: "New" } }).chat?.title).toBe("New");
    expect(factsKey(one)).toBe("chat:dash:c_1");
  });

  test("an agent without a ticket: its chat, or only its project", () => {
    const chat = { id: "c_1", title: "Plans" };
    const board = ["Home -> /", "dash -> /projects/dash"];
    expect(parts(crumbsFor(route("/runs/r1/agent"), { project: "dash", chat }))).toEqual([
      ...board,
      "Chat -> /projects/dash/chat",
      "Plans -> /projects/dash/chat?id=c_1",
      "Agent",
    ]);
    expect(parts(crumbsFor(route("/runs/r1/agent"), { project: "dash" }))).toEqual([
      ...board,
      "Agent",
    ]);
  });

  test("a draft: Home › Project › Draft", () => {
    expect(parts(crumbsFor(route("/drafts/d1"), { project: "dash" }))).toEqual([
      "Home -> /",
      "dash -> /projects/dash",
      "Draft",
    ]);
  });

  test("Settings and unknown pages", () => {
    expect(parts(crumbsFor(route("/settings")))).toEqual(["Home -> /", "Settings"]);
    expect(parts(crumbsFor(route("/nowhere")))).toEqual(["Home -> /", "Not here yet"]);
  });

  test("every link is an address the router knows", () => {
    const pages = [
      crumbsFor(route("/runs/r1/agent"), { project: "my proj", ticket: "DASH-1" }),
      crumbsFor(route("/projects/my%20proj/workflow")),
      crumbsFor(route("/tickets/DASH-1?tab=history"), { project: "my proj" }),
    ];
    for (const crumbs of pages) {
      for (const crumb of crumbs) {
        if (crumb.href === null) continue;
        const url = new URL(crumb.href, "http://board");
        expect(parseRoute(url.pathname, url.search).page).not.toBe("unknown");
      }
      // Only the last part is the current page.
      expect(crumbs.filter((c) => c.href === null)).toHaveLength(1);
      expect(crumbs.at(-1)?.href).toBeNull();
    }
  });
});

describe("crumbTitle", () => {
  test("Home is the board's name; other pages name themselves first", () => {
    expect(crumbTitle(crumbsFor(route("/")))).toBe("Herdr Board");
    expect(crumbTitle(crumbsFor(route("/projects/dash")))).toBe("dash · Herdr Board");
    expect(crumbTitle(crumbsFor(route("/tickets/DASH-1?tab=runs"), { project: "dash" }))).toBe(
      "Runs · DASH-1 · dash · Herdr Board",
    );
  });
});

describe("switchTo", () => {
  test("keeps the kind of page where the other project has one", () => {
    expect(switchTo(route("/projects/a"), "b")).toBe("/projects/b");
    expect(switchTo(route("/projects/a/workflow"), "b")).toBe("/projects/b/workflow");
    expect(switchTo(route("/?project=a"), "b")).toBe("/?project=b");
  });

  test("goes to the other project's board from a ticket, draft or agent", () => {
    expect(switchTo(route("/tickets/A-1"), "b")).toBe("/projects/b");
    expect(switchTo(route("/drafts/d1"), "b")).toBe("/projects/b");
    expect(switchTo(route("/runs/r1/agent"), "b")).toBe("/projects/b");
  });
});

describe("splitForPhone", () => {
  test("keeps the last two parts, the rest under the overflow", () => {
    const crumbs = crumbsFor(route("/tickets/A-1?tab=review"), { project: "a" });
    const { hidden, shown } = splitForPhone(crumbs);
    expect(hidden.map((c) => c.label)).toEqual(["Home", "a"]);
    expect(shown.map((c) => c.label)).toEqual(["A-1", "Review"]);
  });

  test("two parts or fewer need no overflow", () => {
    expect(splitForPhone(crumbsFor(route("/projects/a"))).hidden).toEqual([]);
    expect(splitForPhone(crumbsFor(route("/"))).hidden).toEqual([]);
  });
});

describe("matchProjects", () => {
  test("filters by a part of the slug, ignoring case", () => {
    expect(matchProjects(["dash", "Herdr", "web"], "ER")).toEqual(["Herdr"]);
    expect(matchProjects(["dash", "web"], "  ")).toEqual(["dash", "web"]);
    expect(matchProjects(["dash"], "zzz")).toEqual([]);
  });
});

describe("factsKey", () => {
  test("a ticket's tabs share one key, other tickets don't", () => {
    expect(factsKey(route("/tickets/DASH-1"))).toBe("ticket:DASH-1");
    expect(factsKey(route("/tickets/DASH-1?tab=history"))).toBe("ticket:DASH-1");
    expect(factsKey(route("/tickets/DASH-2"))).toBe("ticket:DASH-2");
  });

  test("drafts and agents have their own keys, pages whose address says all have none", () => {
    expect(factsKey(route("/drafts/d1"))).toBe("draft:d1");
    expect(factsKey(route("/runs/r1/agent"))).toBe("agent:r1");
    for (const href of ["/", "/projects/dash", "/projects/dash/workflow", "/settings"]) {
      expect(factsKey(route(href))).toBeNull();
    }
  });
});

describe("addFacts", () => {
  test("a fact once learned stays while the page reloads", () => {
    const known = addFacts({}, { project: "dash", ticket: null });
    expect(addFacts(known, { project: null, ticket: null })).toEqual({
      project: "dash",
      ticket: null,
      chat: null,
    });
  });

  test("a later fact adds to what is known", () => {
    const known = addFacts({}, { project: null, ticket: "DASH-1" });
    expect(addFacts(known, { project: "dash", ticket: "DASH-1" })).toEqual({
      project: "dash",
      ticket: "DASH-1",
      chat: null,
    });
  });
});
