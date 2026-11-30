import { expect, test } from "bun:test";
import * as core from "./index.ts";
import { PACKAGE_NAME } from "./index.ts";

test("core package is wired up", () => {
  expect(PACKAGE_NAME).toBe("@herdr-board/core");
});

test("core exports the model schemas", () => {
  for (const name of [
    "TicketSchema",
    "TicketFrontMatterSchema",
    "ProjectSchema",
    "ProjectConfigSchema",
    "GlobalConfigSchema",
    "AgentProfileSchema",
    "NodeSchema",
    "WorkflowSchema",
    "WorkflowFileSchema",
    "createWorkflowSchema",
    "RunSchema",
    "ReviewSchema",
    "ReviewSubmissionSchema",
    "ScheduleSchema",
    "DraftSchema",
    "DraftSubmissionSchema",
    "InboxItemSchema",
    "InboxFileSchema",
    "InboxNoticeSchema",
    "deriveInbox",
  ]) {
    expect(core).toHaveProperty(name);
  }
});
