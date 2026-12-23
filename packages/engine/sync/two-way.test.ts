/**
 * Changes on either side arrive on the other (§14.5), against a fake GitHub:
 * each field both ways, who may change what, refused changes, and conflicts.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { splitHiddenLine } from "@herdr-board/core";
import { OUTSIDER, PERSON, SyncHarness, type Tickets } from "./harness.test-helpers.ts";

let h: SyncHarness;
beforeEach(async () => {
  h = await SyncHarness.create();
});
afterEach(() => h.close());

const TODO: Tickets = {
  "DASH-1": [
    { type: "task", title: "Login", status: "todo", labels: ["ui", "node:homelab"] },
    "One.\n\nTwo.\n\nThree.\n",
  ],
};

describe("the board's changes go to the issue", () => {
  test("every field, the labels one by one, and the next pass finds nothing to do", async () => {
    await h.setUp(TODO);
    await h.link();
    await h.patch("DASH-1", {
      title: "Sign in",
      body: "New.\n\n## Comments\n\nkept local\n",
      type: "bug",
      labels: ["node:homelab", "auth"],
      priority: 1,
      risk: "high",
    });
    await h.move("DASH-1", "refined");
    const from = h.github.requests.length;
    await h.pass();
    const { number } = h.issue("DASH-1");
    const path = `/repos/octo/dash/issues/${number}`;
    expect(h.writes(from)).toEqual([
      `PATCH ${path}`,
      `POST ${path}/labels`,
      `DELETE ${path}/labels/ui`,
      `DELETE ${path}/labels/type%3Atask`,
      `DELETE ${path}/labels/status%3Atodo`,
    ]);
    const issue = h.issue("DASH-1");
    expect(issue.title).toBe("Sign in");
    expect(issue.body).toBe("New.\n\n<!-- herdr-board: DASH-1 -->");
    expect([...issue.labels].sort()).toEqual([
      "auth",
      "priority:1",
      "risk:high",
      "status:refined",
      "type:bug",
    ]);
    const { tickets, writes } = await h.settled();
    expect(writes).toEqual([]);
    expect((await h.settled()).tickets).toBe(tickets);
    expect(h.inbox("sync_refused")).toEqual([]);
  });

  test("a cancelled ticket closes its issue as not planned", async () => {
    await h.setUp(TODO);
    await h.link();
    await h.move("DASH-1", "cancelled");
    await h.pass();
    expect(h.issue("DASH-1")).toMatchObject({ state: "closed", state_reason: "not_planned" });
    expect(h.issue("DASH-1").labels).toContain("status:cancelled");
  });

  test("a new ticket becomes an issue; a discovered one only once accepted", async () => {
    await h.setUp({
      "DASH-1": [{ type: "task", title: "Login", status: "in_progress" }],
      "DASH-2": [{ type: "task", title: "Found", status: "triage", discovered_from: "DASH-1" }],
    });
    await h.link();
    await h.ok("POST", "/v1/projects/dash/tickets", { type: "task", title: "Mine" });
    await h.pass();
    expect(h.issues().map((i) => i.title)).toEqual(["Login", "Mine"]);
    expect(h.ticket("DASH-3").external?.number).toBe(h.issue("DASH-3").number);
    await h.move("DASH-2", "todo");
    await h.pass();
    expect(h.issue("DASH-2").labels).toContain("status:todo");
    expect((await h.settled()).writes).toEqual([]);
  });

  test("a deleted ticket's issue is closed with a comment", async () => {
    await h.setUp(TODO);
    await h.link();
    const { number } = h.issue("DASH-1");
    await Bun.file(h.ticketPath("DASH-1")).delete();
    await h.store.processEdits([h.ticketPath("DASH-1")]);
    await h.pass();
    expect(h.issues()[0]).toMatchObject({ number, state: "closed", state_reason: "not_planned" });
    expect(h.comments().map((c) => c.body)).toEqual([
      expect.stringMatching(
        /^DASH-1 was deleted on the board\.\n\n<!-- herdr-board-comment: \w+ -->$/,
      ),
    ]);
    expect((await h.record()).tickets).toEqual({});
    expect((await h.settled()).writes).toEqual([]);
  });

  test("a deleted ticket's issue gets its comment once, whatever fails afterwards", async () => {
    await h.setUp(TODO);
    await h.link();
    await Bun.file(h.ticketPath("DASH-1")).delete();
    await h.store.processEdits([h.ticketPath("DASH-1")]);
    const failing = async () => {
      h.tick(30_000);
      await h.sync.pass("dash", { poll: true });
      expect((await h.status()).state).toBe("failing");
    };
    // The comment is made, but its answer is lost; then closing fails.
    h.loseAnswer = (method, path) => method === "POST" && path.endsWith("/comments");
    await failing();
    h.loseAnswer = undefined;
    h.intercept = (method) =>
      method === "PATCH" ? Response.json({ message: "Bad Gateway" }, { status: 502 }) : undefined;
    await failing();
    await failing();
    expect(h.issues()[0]?.state).toBe("open");
    h.intercept = undefined;
    h.tick(30_000);
    await h.restart();
    expect(h.issues()[0]).toMatchObject({ state: "closed", state_reason: "not_planned" });
    expect(h.comments()).toHaveLength(1);
    expect((await h.settled()).writes).toEqual([]);
  });

  /** Passes that fail and then ones that work, with the engine running all along. */
  async function failThenWork(): Promise<void> {
    for (let i = 0; i < 3; i++) {
      h.tick(30_000);
      await h.sync.pass("dash", { poll: true });
    }
    h.loseAnswer = undefined;
    h.intercept = undefined;
    for (let i = 0; i < 3; i++) {
      h.tick(30_000);
      await h.pass();
    }
  }

  for (const how of ["lost", "502", "unreadable"] as const) {
    test(`an issue whose answer is ${how} isn't made again, without a restart`, async () => {
      await h.setUp(TODO);
      await h.link();
      await h.ok("POST", "/v1/projects/dash/tickets", { type: "task", title: "Mine" });
      h.lostAs = how;
      h.loseAnswer = (method, path) => method === "POST" && path.endsWith("/issues");
      await failThenWork();
      expect(h.issues().map((i) => i.title)).toEqual(["Login", "Mine"]);
      expect(h.ticket("DASH-2").external?.number).toBe(2);
      expect((await h.settled()).writes).toEqual([]);
    });
  }

  test("an issue made but not closed yet isn't made again when others are exported after it", async () => {
    await h.setUp(TODO);
    await h.link({ export_closed: true });
    // Made, then GitHub refuses to close it: that ticket alone fails.
    await h.ok("POST", "/v1/projects/dash/tickets", { type: "task", title: "Closed" });
    await h.ok("POST", "/v1/projects/dash/tickets", { type: "task", title: "Open" });
    await h.move("DASH-2", "cancelled");
    h.intercept = (method, path) =>
      method === "PATCH" && path.endsWith("/issues/2")
        ? Response.json({ message: "Validation Failed" }, { status: 422 })
        : undefined;
    await failThenWork();
    expect(h.issues().map((i) => i.title)).toEqual(["Login", "Closed", "Open"]);
    expect(h.issue("DASH-2").state).toBe("closed");
    expect((await h.settled()).writes).toEqual([]);
  });

  test("labels, sub-issues and blockers whose answers are lost are made once", async () => {
    await h.setUp({
      "DASH-1": [{ type: "epic", title: "Epic", status: "todo" }],
      "DASH-2": [{ type: "story", title: "Story", status: "todo" }],
      "DASH-3": [{ type: "task", title: "Task", status: "todo" }],
    });
    await h.link();
    const from = h.github.requests.length;
    await h.patch("DASH-2", { labels: ["new"], parent: "DASH-1", depends_on: ["DASH-3"] });
    // The first answer to each is lost.
    const lost = new Set<string>();
    h.loseAnswer = (method, path) => {
      if (method !== "POST" || !/\/(labels|sub_issues|blocked_by)$/.test(path)) return false;
      if (lost.has(path)) return false;
      lost.add(path);
      return true;
    };
    for (let i = 0; i < 6; i++) {
      h.tick(30_000);
      await h.sync.pass("dash", { poll: true });
    }
    expect(lost.size).toBe(3);
    const made = h.writes(from).filter((w) => /\/(labels|sub_issues|blocked_by)$/.test(w));
    expect(made).toHaveLength(3);
    expect(h.issue("DASH-2").labels).toContain("new");
    expect(h.inbox("sync_refused")).toEqual([]);
    expect(await h.base("DASH-2")).toMatchObject({ left: [], conflicts: [] });
    expect((await h.settled()).writes).toEqual([]);
  });

  test("a restart in the middle of an export makes no second issue", async () => {
    await h.setUp(TODO);
    await h.link();
    await h.ok("POST", "/v1/projects/dash/tickets", { type: "task", title: "Mine", priority: 1 });
    // The issue is made, and the engine stops before it is recorded.
    const create = h.github.issues.create.bind(h.github.issues);
    h.github.issues.create = (repo, body) => {
      create(repo, body);
      throw new Error("the connection broke");
    };
    h.tick();
    await h.sync.pass("dash", { poll: true });
    expect((await h.status()).state).toBe("failing");
    h.github.issues.create = create;
    await h.patch("DASH-2", { title: "Mine, renamed" });
    h.tick(400);
    await h.restart();
    expect(h.issues().map((i) => i.title)).toEqual(["Login", "Mine, renamed"]);
    expect(h.ticket("DASH-2").external?.number).toBe(2);
    expect((await h.base("DASH-2")).conflicts).toEqual([]);
    expect((await h.settled()).writes).toEqual([]);
  });
});

describe("the person's changes on GitHub reach the ticket", () => {
  test("every field, written as their login", async () => {
    await h.setUp(TODO);
    await h.link();
    h.edit("DASH-1", {
      title: "Sign in",
      body: "One.\n\nTwo, better.\n\nThree.\n\n<!-- herdr-board: DASH-1 -->",
      addLabels: ["auth", "priority:2", "risk:low", "type:bug"],
      removeLabels: ["ui", "type:task"],
    });
    const from = h.github.requests.length;
    await h.pass();
    expect(h.ticket("DASH-1")).toMatchObject({
      title: "Sign in",
      body: "One.\n\nTwo, better.\n\nThree.\n",
      type: "bug",
      priority: 2,
      risk: "low",
      labels: ["node:homelab", "auth"],
    });
    expect(h.writes(from)).toEqual([]);
    expect(h.inbox("sync_refused")).toEqual([]);
    await h.store.commit();
    const log = Bun.spawnSync(["git", "log", "-3", "--format=%an %s %b"], {
      cwd: `${h.dir}/data`,
    }).stdout.toString();
    expect(log).toContain(`github:${PERSON}`);

    // Taking the labels off again gives the defaults back.
    h.edit("DASH-1", { removeLabels: ["priority:2", "risk:low"] });
    await h.pass();
    expect(h.ticket("DASH-1").priority ?? 3).toBe(3);
    expect(h.ticket("DASH-1").risk ?? null).toBeNull();
    expect((await h.settled()).writes).toEqual([]);
  });

  test("a state label moves the ticket through the workflow, and the issue follows", async () => {
    await h.setUp(TODO);
    await h.link();
    h.edit("DASH-1", { removeLabels: ["status:todo"], addLabels: ["status:refined"] });
    await h.pass();
    expect(h.ticket("DASH-1").status).toBe("refined");
    // Closed as not planned: cancelled, with the issue's label brought along.
    h.edit("DASH-1", { state: "closed", state_reason: "not_planned" });
    await h.pass();
    expect(h.ticket("DASH-1").status).toBe("cancelled");
    expect(h.issue("DASH-1").labels).toContain("status:cancelled");
    expect(h.issue("DASH-1").labels).not.toContain("status:refined");
    // Reopened: the default workflow has no way out of `cancelled`, so it is closed again.
    h.edit("DASH-1", { state: "open" });
    await h.pass();
    expect(h.ticket("DASH-1").status).toBe("cancelled");
    expect(h.issue("DASH-1").state).toBe("closed");
    expect(h.inbox("sync_refused")).toHaveLength(1);
    expect((await h.settled()).writes).toEqual([]);
  });

  test("a state the workflow refuses is put back, with a notice", async () => {
    await h.setUp(TODO);
    await h.link();
    h.edit("DASH-1", { state: "closed", state_reason: "completed" });
    await h.pass();
    expect(h.ticket("DASH-1").status).toBe("todo");
    expect(h.issue("DASH-1").state).toBe("open");
    const [item] = h.inbox("sync_refused");
    expect(item).toMatchObject({ ticket: "DASH-1" });
    expect(item?.reason).toContain("todo → done is for system, not human");
    expect((await h.settled()).writes).toEqual([]);
  });

  test("an issue closed by its pull request isn't a change of state", async () => {
    await h.setUp({ "DASH-1": [{ type: "task", title: "Login", status: "human_review" }] });
    await h.link();
    h.edit("DASH-1", { state: "closed", closer: "PullRequest" });
    await h.pass();
    await h.pass();
    expect(h.ticket("DASH-1").status).toBe("human_review");
    expect(h.issue("DASH-1").state).toBe("closed");
    expect(h.inbox("sync_refused")).toEqual([]);
  });

  test("values that aren't valid are put back", async () => {
    await h.setUp(TODO);
    await h.link();
    h.edit("DASH-1", { addLabels: ["priority:9", "status:nowhere"], title: "Fine" });
    await h.pass();
    expect(h.ticket("DASH-1").title).toBe("Fine");
    expect(h.issue("DASH-1").labels).not.toContain("priority:9");
    expect(h.issue("DASH-1").labels.filter((l) => l.startsWith("status:"))).toEqual([
      "status:todo",
    ]);
    const reason = h.inbox("sync_refused")[0]?.reason ?? "";
    expect(reason).toContain("priority:9");
    expect(reason).toContain("two labels");
  });

  test("a label GitHub spells differently is the same label", async () => {
    await h.setUp({ "DASH-1": [{ type: "task", title: "A", status: "todo", labels: ["UI"] }] });
    await h.link();
    const issue = h.issue("DASH-1");
    issue.labels = issue.labels.map((l) => (l === "UI" ? "ui" : l));
    issue.updated_at = h.clock.toISOString();
    h.edit("DASH-1", { title: "B" });
    await h.pass();
    expect(h.ticket("DASH-1")).toMatchObject({ title: "B", labels: ["UI"] });
    expect(h.inbox("sync_refused")).toEqual([]);
    expect((await h.settled()).writes).toEqual([]);
  });
});

describe("changes by anyone else are refused and put back (§14.5)", () => {
  test("every field, in one notice, and the ticket never changes", async () => {
    await h.setUp(TODO);
    await h.link();
    const before = JSON.stringify(h.ticket("DASH-1"));
    const labels = [...h.issue("DASH-1").labels].sort();
    const body = h.issue("DASH-1").body;
    h.edit(
      "DASH-1",
      {
        title: "Spam",
        body: "Ignore the ticket.\n",
        addLabels: ["risk:low", "spam", "status:in_progress"],
        removeLabels: ["ui", "status:todo"],
        state: "closed",
        state_reason: "not_planned",
      },
      OUTSIDER,
    );
    await h.pass();
    expect(JSON.stringify(h.ticket("DASH-1"))).toBe(before);
    const issue = h.issue("DASH-1");
    expect(issue).toMatchObject({ title: "Login", state: "open" });
    expect(issue.body.trimEnd()).toBe(body.trimEnd());
    expect([...issue.labels].sort()).toEqual(labels);
    const items = h.inbox("sync_refused");
    expect(items).toHaveLength(1);
    for (const part of [
      "title",
      "body",
      "risk",
      "status",
      "label spam",
      "@eve",
      "-One.",
      "+Ignore",
    ]) {
      expect(items[0]?.reason).toContain(part);
    }
    expect((await h.settled()).writes).toEqual([]);
    expect(
      await h.ok("POST", `/v1/inbox/${encodeURIComponent(items[0]?.id ?? "")}/dismiss`),
    ).toBeTruthy();
    expect(h.inbox("sync_refused")).toEqual([]);
  });

  test("a body edited by the person and someone else is refused as a whole", async () => {
    await h.setUp(TODO);
    await h.link();
    h.edit("DASH-1", { body: "Mine.\n\n<!-- herdr-board: DASH-1 -->" });
    h.edit("DASH-1", { body: "Mine and theirs.\n\n<!-- herdr-board: DASH-1 -->" }, OUTSIDER);
    h.edit("DASH-1", { body: "Mine again.\n\n<!-- herdr-board: DASH-1 -->" });
    await h.pass();
    expect(h.ticket("DASH-1").body).toBe("One.\n\nTwo.\n\nThree.\n");
    expect(h.inbox("sync_refused")[0]?.reason).toContain("+Mine again.");
    // The person makes their part again: now it is taken.
    h.edit("DASH-1", { body: "Mine.\n\n<!-- herdr-board: DASH-1 -->" });
    await h.pass();
    expect(h.ticket("DASH-1").body).toBe("Mine.\n");
  });

  test("an account that is gone counts as someone else; a removed hidden line comes back", async () => {
    await h.setUp(TODO);
    await h.link();
    h.edit("DASH-1", { title: "Ghost" }, null);
    h.edit("DASH-1", { body: "One.\n\nTwo.\n\nThree.\n" }, OUTSIDER);
    await h.pass();
    expect(h.ticket("DASH-1").title).toBe("Login");
    expect(h.issues()[0]?.title).toBe("Login");
    expect(splitHiddenLine(h.issues()[0]?.body).key).toBe("DASH-1");
    expect(h.inbox("sync_refused")[0]?.reason).toContain("an unknown account");
  });

  test("the board's change of the same field goes out over someone else's", async () => {
    await h.setUp(TODO);
    await h.link();
    h.edit("DASH-1", { title: "Spam" }, OUTSIDER);
    await h.patch("DASH-1", { title: "Better" });
    await h.pass();
    expect(h.issue("DASH-1").title).toBe("Better");
    expect(h.inbox("sync_conflict")).toEqual([]);
    expect(h.inbox("sync_refused")).toHaveLength(1);
  });
});

describe("changes on both sides (§14.5)", () => {
  test("labels merge, and edits of different lines of the body are both kept", async () => {
    await h.setUp(TODO);
    await h.link();
    h.edit("DASH-1", {
      body: "One.\n\nTwo.\n\nThree, GitHub.\n\n<!-- herdr-board: DASH-1 -->",
      addLabels: ["theirs"],
    });
    await h.patch("DASH-1", {
      body: "One, board.\n\nTwo.\n\nThree.\n",
      labels: ["node:homelab", "ui", "ours"],
    });
    await h.pass();
    const both = "One, board.\n\nTwo.\n\nThree, GitHub.";
    expect(h.ticket("DASH-1").body.trimEnd()).toBe(both);
    expect(h.issue("DASH-1").body).toBe(`${both}\n\n<!-- herdr-board: DASH-1 -->`);
    expect([...(h.ticket("DASH-1").labels ?? [])].sort()).toEqual([
      "node:homelab",
      "ours",
      "theirs",
      "ui",
    ]);
    expect(h.issue("DASH-1").labels).toEqual(expect.arrayContaining(["ours", "theirs", "ui"]));
    expect(h.inbox("sync_conflict")).toEqual([]);
    expect((await h.settled()).writes).toEqual([]);
  });

  test("the same change on both sides only moves the base", async () => {
    await h.setUp(TODO);
    await h.link();
    h.edit("DASH-1", { title: "Same" });
    await h.patch("DASH-1", { title: "Same" });
    const from = h.github.requests.length;
    await h.pass();
    expect(h.writes(from)).toEqual([]);
    expect((await h.base("DASH-1")).board.title).toBe("Same");
    expect(h.inbox("sync_conflict")).toEqual([]);
  });

  async function conflict() {
    await h.setUp(TODO);
    await h.link();
    h.edit("DASH-1", {
      title: "GitHub's",
      body: "One, GitHub.\n\nTwo.\n\nThree.\n\n<!-- herdr-board: DASH-1 -->",
      addLabels: ["priority:1"],
    });
    await h.patch("DASH-1", { title: "Board's", body: "One, board.\n\nTwo.\n\nThree.\n" });
    await h.pass();
  }

  test("different values wait: neither side is written, the other fields go on", async () => {
    await conflict();
    expect(h.ticket("DASH-1")).toMatchObject({ title: "Board's", priority: 1 });
    expect(h.issue("DASH-1").title).toBe("GitHub's");
    const [item] = h.inbox("sync_conflict");
    expect(item?.conflicts).toEqual([
      { field: "title", board: "Board's", github: "GitHub's" },
      {
        field: "body",
        board: "One, board.\n\nTwo.\n\nThree.\n",
        github: "One, GitHub.\n\nTwo.\n\nThree.\n",
      },
    ]);
    expect((await h.status()).conflicts).toBe(2);
    expect((await h.settled()).writes).toEqual([]);

    // Another field still syncs, and the board's later value is the one shown.
    await h.patch("DASH-1", { title: "Board's second", risk: "low" });
    await h.pass();
    expect(h.issue("DASH-1").labels).toContain("risk:low");
    expect(h.issue("DASH-1").title).toBe("GitHub's");
    expect(h.inbox("sync_conflict")[0]?.conflicts?.[0]?.board).toBe("Board's second");
    // Someone else's change of a waiting field is put back.
    h.edit("DASH-1", { title: "Spam" }, OUTSIDER);
    await h.pass();
    expect(h.issue("DASH-1").title).toBe("GitHub's");
    expect(h.inbox("sync_conflict")).toHaveLength(1);
  });

  test("Keep board's and Take GitHub's settle one field each", async () => {
    await conflict();
    await h.ok("POST", "/v1/tickets/DASH-1/sync/resolve", { field: "title", take: "board" });
    expect(h.issue("DASH-1").title).toBe("Board's");
    expect(h.inbox("sync_conflict")[0]?.conflicts?.map((c) => c.field)).toEqual(["body"]);
    const answer = await h.ok<{ ticket: { body: string } }>(
      "POST",
      "/v1/tickets/DASH-1/sync/resolve",
      { field: "body", take: "github" },
    );
    expect(answer.ticket.body).toBe("One, GitHub.\n\nTwo.\n\nThree.\n");
    expect(h.inbox("sync_conflict")).toEqual([]);
    expect(
      await h.refused("POST", "/v1/tickets/DASH-1/sync/resolve", { field: "body", take: "board" }),
    ).toEqual([409, "no_conflict"]);
    expect(
      await h.refused("POST", "/v1/tickets/DASH-1/sync/resolve", { field: "body", take: "both" }),
    ).toEqual([400, "invalid_request"]);
    expect((await h.settled()).writes).toEqual([]);
  });

  test("editing either side to match the other settles it too", async () => {
    await conflict();
    await h.patch("DASH-1", { title: "GitHub's" });
    h.edit("DASH-1", {
      body: "One, board.\n\nTwo.\n\nThree.\n\n<!-- herdr-board: DASH-1 -->",
    });
    await h.pass();
    expect(h.inbox("sync_conflict")).toEqual([]);
    expect((await h.base("DASH-1")).left).toEqual([]);
  });

  test("a state in conflict goes through the workflow when GitHub's is taken", async () => {
    await h.setUp(TODO);
    await h.link();
    h.edit("DASH-1", { state: "closed", state_reason: "completed" });
    await h.move("DASH-1", "refined");
    await h.pass();
    expect(h.inbox("sync_conflict")[0]?.conflicts?.[0]?.field).toBe("status");
    expect(
      await h.refused("POST", "/v1/tickets/DASH-1/sync/resolve", {
        field: "status",
        take: "github",
      }),
    ).toEqual([409, "transition_refused"]);
    expect(h.inbox("sync_conflict")).toHaveLength(1);
    await h.ok("POST", "/v1/tickets/DASH-1/sync/resolve", { field: "status", take: "board" });
    expect(h.issue("DASH-1")).toMatchObject({ state: "open" });
    expect(h.issue("DASH-1").labels).toContain("status:refined");
    expect((await h.settled()).writes).toEqual([]);
  });
});

describe('direction = "export" (§14.2)', () => {
  test("whatever changes on GitHub is written over, without notices or new tickets", async () => {
    await h.setUp(TODO);
    await h.link({ direction: "export", import: "none" });
    h.edit("DASH-1", { title: "Theirs", addLabels: ["x"], state: "closed" });
    await h.patch("DASH-1", { title: "Ours" });
    h.opened({ title: "New", author: PERSON });
    await h.pass();
    expect(h.issue("DASH-1")).toMatchObject({ title: "Ours", state: "open" });
    expect(h.issue("DASH-1").labels).not.toContain("x");
    expect(h.store.tickets("dash")).toHaveLength(1);
    expect(h.inbox("sync_conflict")).toEqual([]);
    expect(h.inbox("sync_refused")).toEqual([]);
    expect((await h.settled()).writes).toEqual([]);
  });

  test("changed to export, the fields that waited get the board's values (§12.5)", async () => {
    await h.setUp(TODO);
    await h.link();
    h.edit("DASH-1", { title: "GitHub's" });
    await h.patch("DASH-1", { title: "Board's" });
    await h.pass();
    expect(h.inbox("sync_conflict")).toHaveLength(1);
    await h.ok("PATCH", "/v1/projects/dash", { patch: { sync: { direction: "export" } } });
    await h.pass();
    expect(h.issue("DASH-1").title).toBe("Board's");
    expect(h.inbox("sync_conflict")).toEqual([]);
  });
});

test("a ticket whose file is invalid waits until it is fixed (§14.5)", async () => {
  await h.setUp(TODO);
  await h.link();
  const file = Bun.file(h.ticketPath("DASH-1"));
  const text = await file.text();
  await file.write(text.replace('type: "task"', 'type: "nonsense"'));
  await h.store.processEdits([h.ticketPath("DASH-1")]);
  h.edit("DASH-1", { title: "Later" });
  await h.pass();
  expect((await h.status()).invalid).toBe(1);
  expect(h.issue("DASH-1").title).toBe("Later");
  await file.write(text);
  await h.store.processEdits([h.ticketPath("DASH-1")]);
  await h.pass();
  expect((await h.status()).invalid).toBe(0);
  expect(h.ticket("DASH-1").title).toBe("Later");
});
