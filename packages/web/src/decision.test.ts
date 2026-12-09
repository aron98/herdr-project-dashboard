import { expect, test } from "bun:test";
import { decisionMessage } from "@herdr-board/core/ticket-dialog";
import type { DecidedTicket } from "./decision.ts";

const note = (kind: "approve" | "changes" | "cancel", ticket: DecidedTicket | null) =>
  decisionMessage(kind, null, ticket?.status, ticket?.agent);

test("Request changes promises a rework run only when one can start", () => {
  expect(note("changes", { status: "in_progress" })).toEqual({
    text: "Changes requested (now in_progress). The dispatcher starts a rework run when it can.",
    error: false,
  });
  const never = note("changes", { status: "in_progress", agent: "never" });
  expect(never.text).toBe(
    "Changes requested (now in_progress). No rework run starts: the ticket is set to agent: never.",
  );
  expect(never.text).not.toContain("a rework run starts");
});

test("Approve and Cancel say what happened", () => {
  expect(note("approve", { status: "done" }).text).toBe("Approved (now done)");
  expect(note("cancel", { status: "cancelled" }).text).toBe("Cancelled (now cancelled)");
  expect(note("cancel", null).text).toBe("Cancelled");
});
