/** The operations the sidecar forwards (§7.9), and that nothing else matches. */
import { expect, test } from "bun:test";
import { ID_PATTERN, TICKET_KEY_PATTERN } from "../../../packages/core/model/common.ts";
import { matchRoute, PROJECT_SLUG, ROUTES, TICKET_KEY } from "./routes.ts";

test("the skill's patterns are the core's", () => {
  expect(TICKET_KEY.source).toBe(TICKET_KEY_PATTERN.source);
  expect(PROJECT_SLUG.source).toBe(ID_PATTERN.source);
});

test("there are exactly the six operations, and a project chat's (§9.3)", () => {
  expect(new Set(ROUTES.map((r) => r.operation))).toEqual(
    new Set([
      "submit",
      "review_submit",
      "ticket_new",
      "draft_submit",
      "ticket_show",
      "permissions_request",
      "chat_reply",
      "project_show",
      "board_show",
      "ticket_list",
      "workflow_show",
      "schedule_list",
      "schedule_show",
      "ticket_runs",
      "ticket_history",
      "ticket_transitions",
      "inbox",
      "draft_show",
    ]),
  );
});

test("each operation matches its method and path", () => {
  expect(matchRoute("POST", "/v1/tickets/DASH-42/submit")).toEqual({
    operation: "submit",
    path: "/v1/tickets/DASH-42/submit",
    params: ["DASH-42"],
  });
  expect(matchRoute("POST", "/v1/tickets/DASH-42/reviews")?.operation).toBe("review_submit");
  expect(matchRoute("POST", "/v1/projects/dash/tickets")?.operation).toBe("ticket_new");
  expect(matchRoute("POST", "/v1/drafts")?.operation).toBe("draft_submit");
  expect(matchRoute("GET", "/v1/tickets/DASH-42")?.operation).toBe("ticket_show");
  expect(matchRoute("POST", "/v1/tickets/DASH-42/permissions/request")?.operation).toBe(
    "permissions_request",
  );
});

test("a chat's operations match, with only the query they take", () => {
  const chat = "/v1/chats/c_0123456789ab/replies";
  expect(matchRoute("POST", chat)?.operation).toBe("chat_reply");
  const reads: [string, string][] = [
    ["/v1/projects/dash", "project_show"],
    ["/v1/projects/dash/board", "board_show"],
    ["/v1/projects/dash/tickets", "ticket_list"],
    ["/v1/projects/dash/workflow", "workflow_show"],
    ["/v1/projects/dash/schedules", "schedule_list"],
    ["/v1/projects/dash/schedules/weekly", "schedule_show"],
    ["/v1/tickets/DASH-42/runs", "ticket_runs"],
    ["/v1/tickets/DASH-42/history", "ticket_history"],
    ["/v1/tickets/DASH-42/transitions", "ticket_transitions"],
    ["/v1/drafts/2026-12-01-chat-split", "draft_show"],
  ];
  for (const [path, operation] of reads) {
    expect(matchRoute("GET", path)?.operation).toBe(operation as never);
  }
  const query = (text: string) => new URLSearchParams(text);
  expect(matchRoute("GET", "/v1/inbox", query("project=dash&as=human"))?.path).toBe(
    "/v1/inbox?project=dash",
  );
  expect(matchRoute("GET", "/v1/inbox", query("project=../x"))).toBeNull();
  expect(
    matchRoute("GET", "/v1/projects/dash/tickets", query("status=todo,done&q=a b&x=1"))?.path,
  ).toBe("/v1/projects/dash/tickets?status=todo%2Cdone&q=a+b");
});

test("anything else matches nothing", () => {
  const refused: [string, string][] = [
    ["GET", "/v1/tickets/DASH-42/submit"],
    ["PATCH", "/v1/tickets/DASH-42"],
    ["DELETE", "/v1/tickets/DASH-42"],
    ["POST", "/v1/tickets/DASH-42"],
    ["POST", "/v1/tickets/DASH-42/transition"],
    ["POST", "/v1/tickets/DASH-42/decision"],
    ["GET", "/v1/projects/dash/chats"],
    ["POST", "/v1/projects/dash/chats"],
    ["GET", "/v1/chats/c_0123456789ab"],
    ["POST", "/v1/chats/c_0123456789ab/messages"],
    ["POST", "/v1/chats/c_0123456789ab/end"],
    ["POST", "/v1/chats/other/replies"],
    ["POST", "/v1/projects/dash/schedules"],
    // The person's sign-off (§7.12): never through the bridge.
    ["POST", "/v1/tickets/DASH-42/permissions/approve"],
    ["POST", "/v1/tickets/DASH-42/permissions/refuse"],
    ["GET", "/v1/permissions"],
    ["POST", "/v1/runs/r_1/bridge"],
    ["POST", "/v1/runs/r_1/cancel"],
    ["GET", "/v1/runs/r_1/attach"],
    ["GET", "/v1/health"],
    ["GET", "/v1/inbox"],
    ["POST", "/v1/projects"],
    ["POST", "/v1/drafts/d1/accept"],
    ["GET", "/v1/drafts/d1"],
    ["DELETE", "/v1/drafts/d1"],
    ["GET", "/v1/drafts"],
    ["POST", "/v1/runs/r_1/draft"],
    ["POST", "/v1/projects/dash/plan"],
    ["GET", "/v1/tickets/DASH-42/"],
    ["GET", "/v1/tickets/dash-42"],
    ["GET", "/v1/tickets/DASH-0"],
    ["GET", "/v1/tickets/DASH-42%2Fsubmit"],
    ["GET", "/v1//tickets/DASH-42"],
    ["POST", "/v1/projects/../tickets"],
    ["POST", "/v1/projects/Dash/tickets"],
    ["GET", "v1/tickets/DASH-42"],
    ["GET", "/"],
  ];
  for (const [method, path] of refused) expect(matchRoute(method, path)).toBeNull();
});
