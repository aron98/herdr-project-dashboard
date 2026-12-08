import { expect, test } from "bun:test";
import { decisionNote } from "./decision.ts";

test("Request changes promises a rework run only when one can start", () => {
  expect(decisionNote("changes", { status: "in_progress" })).toEqual({
    text: "Changes requested (now in_progress). The dispatcher starts a rework run when it can.",
    error: false,
  });
  const never = decisionNote("changes", { status: "in_progress", agent: "never" });
  expect(never.text).toBe(
    "Changes requested (now in_progress). No rework run starts: the ticket is set to agent: never.",
  );
  expect(never.text).not.toContain("a rework run starts");
});

test("Approve and Cancel say what happened", () => {
  expect(decisionNote("approve", { status: "done" }).text).toBe("Approved (now done)");
  expect(decisionNote("cancel", { status: "cancelled" }).text).toBe("Cancelled (now cancelled)");
  expect(decisionNote("cancel", null).text).toBe("Cancelled");
});
