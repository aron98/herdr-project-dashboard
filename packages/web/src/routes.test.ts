import { describe, expect, test } from "bun:test";
import { NEW_SCHEDULE } from "@herdr-board/core/view-actions";
import {
  agentPath,
  boardPath,
  chatPagePath,
  draftPath,
  homePath,
  NEW_PROJECT_PATH,
  newTicketPagePath,
  parseRoute,
  SETTINGS_PATH,
  schedulesPagePath,
  ticketPath,
  workflowPath,
} from "./routes.ts";

function route(href: string) {
  const url = new URL(href, "http://board");
  return parseRoute(url.pathname, url.search);
}

describe("parseRoute", () => {
  test("Home is the start page, its inbox filtered by ?project=", () => {
    expect(route("/")).toEqual({ page: "home", project: null });
    expect(route("/?project=dash")).toEqual({ page: "home", project: "dash" });
    expect(route("/?project=")).toEqual({ page: "home", project: null });
  });

  test("every path builder round-trips", () => {
    expect(route(homePath("my proj"))).toEqual({ page: "home", project: "my proj" });
    expect(route(boardPath("dash"))).toEqual({ page: "board", project: "dash" });
    expect(route(workflowPath("dash"))).toEqual({ page: "workflow", project: "dash" });
    expect(route(ticketPath("DASH-1"))).toEqual({ page: "ticket", key: "DASH-1", tab: null });
    expect(route(ticketPath("DASH-1", "review"))).toEqual({
      page: "ticket",
      key: "DASH-1",
      tab: "review",
    });
    expect(route(draftPath("d1"))).toEqual({ page: "draft", id: "d1" });
    expect(route(agentPath("r/1"))).toEqual({ page: "agent", run: "r/1" });
    expect(route(SETTINGS_PATH)).toEqual({ page: "settings" });
    expect(route(NEW_PROJECT_PATH)).toEqual({ page: "new-project" });
    expect(route(newTicketPagePath("dash"))).toEqual({ page: "new-ticket", project: "dash" });
    const schedules = { page: "schedules", project: "dash" } as const;
    expect(route(schedulesPagePath("dash"))).toEqual({ ...schedules, id: null });
    // A schedule may be called "new"; the marker for an unsaved one is no id.
    for (const id of ["new", NEW_SCHEDULE]) {
      expect(route(schedulesPagePath("dash", id))).toEqual({ ...schedules, id });
    }
    expect(route(chatPagePath("dash"))).toEqual({ page: "chat", project: "dash", id: null });
    expect(route(chatPagePath("dash", "c_1"))).toEqual({
      page: "chat",
      project: "dash",
      id: "c_1",
    });
    expect(route(schedulesPagePath("dash", "a&b"))).toEqual({ ...schedules, id: "a&b" });
  });

  test("details is the default tab; unknown tabs are ignored", () => {
    expect(ticketPath("DASH-1", "details")).toBe("/tickets/DASH-1");
    expect(route("/tickets/DASH-1?tab=nope")).toEqual({ page: "ticket", key: "DASH-1", tab: null });
  });

  test("every tab of the ticket dialog has an address", () => {
    for (const tab of ["dependencies", "review", "runs", "history"] as const) {
      expect(route(ticketPath("DASH-1", tab))).toEqual({ page: "ticket", key: "DASH-1", tab });
    }
  });

  test("anything else is unknown", () => {
    expect(route("/nope")).toEqual({ page: "unknown", path: "/nope" });
    expect(route("/projects/dash/extra")).toEqual({
      page: "unknown",
      path: "/projects/dash/extra",
    });
    expect(route("/tickets")).toEqual({ page: "unknown", path: "/tickets" });
  });
});
