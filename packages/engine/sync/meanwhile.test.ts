/**
 * What people change on GitHub while the sync is at work is neither lost nor
 * written over (§14.5): edits between the sync's read of an issue and its
 * write, in the instant of the write, and in the second of a read, as
 * GitHub's times are whole seconds.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { FakeProject, IssueEdit } from "../../../test/fake-github/issues.ts";
import { OUTSIDER, PERSON, SyncHarness, type Tickets } from "./harness.test-helpers.ts";

let h: SyncHarness;
beforeEach(async () => {
  h = await SyncHarness.create();
});
afterEach(() => h.close());

const TICKETS: Tickets = {
  "DASH-1": [{ type: "epic", title: "First", status: "todo" }],
  "DASH-2": [
    { type: "task", title: "Second", status: "todo", labels: ["ui"], priority: 2 },
    "One.\n\nTwo.\n\nThree.\n",
  ],
  "DASH-3": [{ type: "task", title: "Third", status: "todo" }],
};
const BODY = "One.\n\nTwo.\n\nThree, GitHub.\n\n<!-- herdr-board: DASH-2 -->";

const isWrite = (n: number) => (method: string, path: string) =>
  method !== "GET" && new RegExp(`/issues/${n}(/|$)`).test(path);
const refusals = () =>
  h
    .inbox("sync_refused")
    .map((i) => i.reason)
    .join("\n");
const waiting = () => h.inbox("sync_conflict").flatMap((i) => i.conflicts ?? []);

async function linked(tickets: Tickets = TICKETS): Promise<void> {
  await h.setUp(tickets);
  await h.link();
  await h.pass();
}

/** Passes until nothing is left to do. */
async function settle(): Promise<void> {
  h.intercept = undefined;
  for (let i = 0; i < 3; i++) await h.pass();
  expect((await h.settled()).writes).toEqual([]);
}

/** The person's change of each kind of field, and how it shows on the ticket. */
const CHANGES: [string, IssueEdit, Record<string, unknown>][] = [
  ["the title", { title: "Person's" }, { title: "Person's" }],
  ["the body", { body: BODY }, { body: "One.\n\nTwo.\n\nThree, GitHub.\n" }],
  ["a label added", { addLabels: ["urgent"] }, { labels: ["ui", "urgent"] }],
  ["a label removed", { removeLabels: ["ui"] }, { labels: [] }],
  ["the priority", { removeLabels: ["priority:2"], addLabels: ["priority:4"] }, { priority: 4 }],
  ["the risk", { addLabels: ["risk:low"] }, { risk: "low" }],
  ["the type", { removeLabels: ["type:task"], addLabels: ["type:bug"] }, { type: "bug" }],
  ["the state", { state: "closed", state_reason: "not_planned" }, { status: "cancelled" }],
  [
    "the state's label",
    { removeLabels: ["status:todo"], addLabels: ["status:refined"] },
    { status: "refined" },
  ],
  ["the parent", { parent: 1 }, { parent: "DASH-1" }],
  ["a blocker", { addBlockedBy: [3] }, { depends_on: ["DASH-3"] }],
];

describe("an edit of another field than the one the board writes", () => {
  for (const [what, change, shows] of CHANGES) {
    const own = what === "the title" ? { risk: "high" } : { title: "Board's" };

    test(`${what}, between the pass's read and the write`, async () => {
      await linked();
      await h.patch("DASH-1", { priority: 1 });
      await h.patch("DASH-2", own);
      // Both issues are read; the first is being written.
      const done = h.before(isWrite(1), () => h.editNow(2, change));
      await h.pass();
      expect(done()).toBe(true);
      await settle();
      expect(h.ticket("DASH-2")).toMatchObject({ ...own, ...shows });
      expect(refusals()).toBe("");
      expect(waiting()).toEqual([]);
    });

    test(`${what}, in the instant of the write`, async () => {
      await linked();
      await h.patch("DASH-2", own);
      const done = h.before(isWrite(2), () => h.editNow(2, change));
      await h.pass();
      expect(done()).toBe(true);
      await settle();
      expect(h.ticket("DASH-2")).toMatchObject({ ...own, ...shows });
      expect(refusals()).toBe("");
      expect(waiting()).toEqual([]);
    });

    test(`${what}, in the second the issue is read`, async () => {
      await linked();
      // The poll reads this one, and in the same second there is another.
      h.edit("DASH-2", { addLabels: ["seen"] });
      await h.sync.pass("dash", { poll: true });
      expect(h.ticket("DASH-2").labels).toContain("seen");
      h.editNow(2, change);
      await settle();
      const { labels, ...rest } = shows as { labels?: string[] };
      expect(h.ticket("DASH-2")).toMatchObject(rest);
      expect(h.ticket("DASH-2").labels).toContain("seen");
      for (const label of labels ?? []) expect(h.ticket("DASH-2").labels).toContain(label);
      if (labels?.length === 0) expect(h.ticket("DASH-2").labels).not.toContain("ui");
      expect(refusals()).toBe("");
    });
  }

  test("the label someone adds stays while the board changes others, one by one", async () => {
    await linked();
    await h.patch("DASH-2", { labels: ["mine"], priority: 1 });
    const from = h.github.requests.length;
    h.before(
      (method) => method === "DELETE",
      () => h.editNow(2, { addLabels: ["urgent"] }),
    );
    await h.pass();
    expect(h.issue("DASH-2").labels).toContain("urgent");
    await settle();
    expect([...(h.ticket("DASH-2").labels ?? [])].sort()).toEqual(["mine", "urgent"]);
    expect([...h.issue("DASH-2").labels].sort()).toEqual([
      "mine",
      "priority:1",
      "status:todo",
      "type:task",
      "urgent",
    ]);
    // No write carries the whole set.
    for (const r of h.github.requests.slice(from)) {
      if (r.method === "PATCH") expect(r.body).not.toHaveProperty("labels");
    }
  });

  test("a comment written meanwhile comes in", async () => {
    await linked();
    await h.patch("DASH-2", { title: "Board's" });
    h.before(isWrite(2), () => {
      h.github.issues.comment(h.github.knownRepo(h.repo), 2, PERSON, "Meanwhile.");
    });
    await h.pass();
    await settle();
    expect(h.ticket("DASH-2")).toMatchObject({ title: "Board's" });
    expect(h.ticket("DASH-2").body).toContain("> Meanwhile.");
  });
});

describe("an edit of the very field the board writes", () => {
  const SAME: [string, Record<string, unknown>, IssueEdit, string][] = [
    ["title", { title: "Board's" }, { title: "Person's" }, "title"],
    ["body", { body: "One.\n\nTwo.\n\nThree, board.\n" }, { body: BODY }, "body"],
    [
      "priority",
      { priority: 1 },
      { removeLabels: ["priority:2"], addLabels: ["priority:4"] },
      "priority",
    ],
    ["parent", { parent: "DASH-1" }, { parent: 4 }, "parent"],
  ];
  const more: Tickets = { ...TICKETS, "DASH-4": [{ type: "epic", title: "E", status: "todo" }] };

  for (const [what, own, change, field] of SAME) {
    test(`${what}: between the read and the write it is a conflict`, async () => {
      await linked(more);
      await h.patch("DASH-1", { priority: 1 });
      await h.patch("DASH-2", own);
      h.before(isWrite(1), () => h.editNow(2, change));
      await h.pass();
      expect(waiting().map((c) => c.field)).toEqual([field as never]);
      expect(h.ticket("DASH-2")).toMatchObject(own);
      expect((await h.settled()).writes).toEqual([]);
    });
  }

  test("a title written over in the instant of the write is told of, with its text", async () => {
    await linked();
    await h.patch("DASH-2", { title: "Board's" });
    h.before(isWrite(2), () => h.editNow(2, { title: "Person's" }));
    await h.pass();
    await settle();
    expect(h.issue("DASH-2").title).toBe("Board's");
    expect(refusals()).toContain("title by @octo");
    expect(refusals()).toContain('"Person\'s"');
  });

  test("a body written over in the instant of the write is told of", async () => {
    await linked();
    await h.patch("DASH-2", { body: "Board's.\n" });
    h.before(isWrite(2), () => h.editNow(2, { body: BODY }));
    await h.pass();
    await settle();
    expect(h.issue("DASH-2").body).toStartWith("Board's.");
    expect(refusals()).toContain("body by @octo");
    expect(refusals()).toContain("edit history");
  });

  test("a state written over in the instant of the write is told of", async () => {
    await linked();
    await h.move("DASH-2", "cancelled");
    h.before(isWrite(2), () => h.editNow(2, { state: "closed", state_reason: "completed" }));
    await h.pass();
    await settle();
    expect(h.issue("DASH-2").state_reason).toBe("not_planned");
    expect(refusals()).toContain("state by @octo");
    expect(refusals()).toContain("closed:completed");
  });

  test("a parent set in the instant of the write isn't replaced: it is a conflict", async () => {
    await linked(more);
    await h.patch("DASH-2", { parent: "DASH-1" });
    const done = h.before(
      (method, path) => method === "POST" && path.endsWith("/sub_issues"),
      () => h.editNow(2, { parent: 4 }),
    );
    await h.pass();
    expect(done()).toBe(true);
    expect(h.issue("DASH-2").parent).toBe(4);
    expect(waiting().map((c) => c.field)).toEqual(["parent" as never]);
  });

  test("a priority changed in the instant of the write is never dropped without a word", async () => {
    await linked();
    await h.patch("DASH-2", { priority: 1 });
    h.before(isWrite(2), () =>
      h.editNow(2, { removeLabels: ["priority:2"], addLabels: ["priority:4"] }),
    );
    await h.pass();
    await settle();
    expect(waiting().length + refusals().length).toBeGreaterThan(0);
  });

  test("an outsider's change in between is put back and told of once", async () => {
    await linked();
    await h.patch("DASH-1", { priority: 1 });
    await h.patch("DASH-2", { risk: "high" });
    h.before(isWrite(1), () => h.editNow(2, { title: "Spam", addLabels: ["spam"] }, OUTSIDER));
    await h.pass();
    await settle();
    expect(h.issue("DASH-2").title).toBe("Second");
    expect(h.issue("DASH-2").labels).not.toContain("spam");
    expect(refusals().split("\n")).toHaveLength(2);
  });

  /** The labels' write fails after the issue's own went through, `act` right before that one. */
  const cutShort = (act?: () => void) => {
    let done = false;
    h.intercept = (method, path) => {
      if (method === "PATCH" && path.endsWith("/issues/2") && !done) {
        done = true;
        act?.();
      }
      return method === "POST" && path.endsWith("/issues/2/labels")
        ? Response.json({ message: "Bad gateway" }, { status: 502 })
        : undefined;
    };
  };
  const goOn = async () => {
    expect((await h.status()).state).toBe("failing");
    h.intercept = undefined;
    h.tick(400);
    await h.restart();
    await settle();
  };

  test("an edit that was merged isn't told of as written over after a write cut short", async () => {
    await linked();
    h.edit("DASH-2", { title: "Person's", body: BODY });
    await h.patch("DASH-2", { body: "One, board.\n\nTwo.\n\nThree.\n", priority: 1 });
    cutShort();
    h.tick();
    await h.sync.pass("dash", { poll: true });
    await goOn();
    expect(h.issue("DASH-2").body).toContain("One, board.\n\nTwo.\n\nThree, GitHub.");
    expect(h.issue("DASH-2").labels).toContain("priority:1");
    expect(h.ticket("DASH-2").title).toBe("Person's");
    expect(refusals()).toBe("");
  });

  test("a state written over is told of also when the write was cut short", async () => {
    await linked();
    await h.move("DASH-2", "cancelled");
    cutShort(() => h.editNow(2, { state: "closed", state_reason: "completed" }));
    h.tick();
    await h.sync.pass("dash", { poll: true });
    await goOn();
    expect(h.issue("DASH-2").state_reason).toBe("not_planned");
    expect(refusals()).toContain("state by @octo");
  });

  test("the board's part of a merge still goes out when the issue changes before it is written", async () => {
    await linked();
    h.edit("DASH-2", { body: BODY, addLabels: ["theirs"] });
    await h.patch("DASH-2", { body: "One, board.\n\nTwo.\n\nThree.\n", labels: ["ui", "ours"] });
    // The read right before the write finds another title.
    let gets = 0;
    h.intercept = (method, path) => {
      if (method === "GET" && path.endsWith("/issues/2") && ++gets === 2) {
        h.editNow(2, { title: "Person's" });
      }
      return undefined;
    };
    await h.pass();
    await settle();
    expect(h.ticket("DASH-2").title).toBe("Person's");
    expect(h.ticket("DASH-2").body).toBe("One, board.\n\nTwo.\n\nThree, GitHub.\n");
    expect(h.issue("DASH-2").body).toContain("One, board.\n\nTwo.\n\nThree, GitHub.");
    expect(h.issue("DASH-2").labels).toEqual(expect.arrayContaining(["ours", "theirs", "ui"]));
  });
});

describe('the project field (status = "project")', () => {
  let board: FakeProject;
  beforeEach(async () => {
    h.repo = "acme/dash";
    h.github.repo("acme/dash", { ownerType: "Organization" });
    h.github.install({
      id: 8,
      account: "acme",
      permissions: { issues: "write", metadata: "read", organization_projects: "write" },
    });
    board = h.github.issues.project("acme", 3, "Status", [
      "Triage",
      "To do",
      "Refined",
      "In progress",
      "Agent review",
      "Human review",
      "Merging",
      "Done",
      "Cancelled",
    ]);
    await h.setUp(TICKETS);
    await h.link({ status: "project", project: "https://github.com/orgs/acme/projects/3" });
    await h.pass();
  });
  const set = (option: string) =>
    h.github.issues.setItem(board, h.issue("DASH-2"), "Status", option, PERSON);
  const shown = () => h.github.issues.projectValue(board, h.issue("DASH-2"));

  /** Does `act` right before the GraphQL operation `name` is answered. */
  const beforeOperation = (name: string, act: () => void) => {
    const { graphql } = h.github.issues;
    let done = false;
    h.github.issues.graphql = function (this: typeof h.github.issues, request, ...rest) {
      if (!done && request.query?.includes(name)) {
        done = true;
        act();
      }
      return graphql.call(this, request, ...rest);
    };
  };

  test("changed before it is written, it is a conflict", async () => {
    await h.move("DASH-2", "refined");
    beforeOperation("BoardAddProjectItem", () => set("In progress"));
    await h.pass();
    expect(shown()).toBe("In progress");
    expect(waiting().map((c) => c.field)).toEqual(["status" as never]);
  });

  test("written over in the instant of the write, it is told of", async () => {
    await h.move("DASH-2", "refined");
    beforeOperation("BoardSetProjectField", () => set("In progress"));
    await h.pass();
    await h.pass();
    expect(shown()).toBe("Refined");
    expect(refusals()).toContain("project field by @octo");
    expect(refusals()).toContain("In progress");
  });
});

describe("issues the sync takes in", () => {
  const line = (n: number) => (method: string, path: string) =>
    method === "PATCH" && path.endsWith(`/issues/${n}`);
  const readAgain = (n: number) => (method: string, path: string) =>
    method === "GET" && path.endsWith(`/issues/${n}`);

  for (const [when, matches] of [
    ["before it is read again", readAgain],
    ["in the instant of the write", line],
  ] as const) {
    test(`a new issue edited ${when}`, async () => {
      await linked({ "DASH-1": [{ type: "task", title: "Login", status: "todo" }] });
      const issue = h.opened({
        title: "New",
        body: "Text.",
        author: PERSON,
        labels: { x: OUTSIDER },
      });
      const done = h.before(matches(issue.number), () =>
        h.editNow(issue.number, { title: "New, better", addLabels: ["urgent", "risk:low"] }),
      );
      await h.pass();
      expect(done()).toBe(true);
      await settle();
      expect(h.ticketOf(issue.number)).toMatchObject({
        title: "New, better",
        labels: ["urgent"],
        risk: "low",
      });
      expect(issue.labels).toEqual(expect.arrayContaining(["urgent", "risk:low"]));
      expect(issue.labels).not.toContain("x");
      expect(refusals()).toBe("");
    });
  }

  test("a new issue whose body is edited after its ticket is made", async () => {
    await linked({ "DASH-1": [{ type: "task", title: "Login", status: "todo" }] });
    const issue = h.opened({ title: "New", body: "Text.", author: PERSON });
    let gets = 0;
    h.intercept = (method, path) => {
      if (readAgain(issue.number)(method, path) && ++gets === 2) {
        h.editNow(issue.number, { body: "Text, better." });
      }
      return undefined;
    };
    await h.pass();
    expect(gets).toBeGreaterThan(1);
    await settle();
    expect(h.ticketOf(issue.number)?.body).toBe("Text, better.\n");
    expect(issue.body).toStartWith("Text, better.\n\n<!-- herdr-board: ");
    expect(refusals()).toBe("");
  });

  test("a new issue's body written over by the hidden line is told of", async () => {
    await linked({ "DASH-1": [{ type: "task", title: "Login", status: "todo" }] });
    const issue = h.opened({ title: "New", body: "Text.", author: PERSON });
    h.before(line(issue.number), () => h.editNow(issue.number, { body: "Text, better." }));
    await h.pass();
    await settle();
    expect(refusals()).toContain("body by @octo");
  });

  test("the first import: an issue edited after the link read it", async () => {
    await h.setUp({});
    const issue = h.github.issue(h.repo, { title: "Old", body: "Text.", author: PERSON });
    h.tick();
    const done = h.before(readAgain(issue.number), () =>
      h.editNow(issue.number, { title: "Old, better", body: "Better.", addLabels: ["urgent"] }),
    );
    await h.link();
    expect(done()).toBe(true);
    await settle();
    expect(h.ticketOf(issue.number)).toMatchObject({
      title: "Old, better",
      body: "Better.\n",
      labels: ["urgent"],
    });
    expect(issue.body).toStartWith("Better.\n\n<!-- herdr-board: ");
    expect(refusals()).toBe("");
  });

  test("a matched issue edited after the link read it", async () => {
    await h.setUp({
      "DASH-1": [
        {
          type: "task",
          title: "Same",
          status: "todo",
          external: {
            adapter: "github",
            repo: "octo/dash",
            number: 1,
            url: "https://github.com/octo/dash/issues/1",
          },
        },
        "Text.\n",
      ],
    });
    h.github.issue(h.repo, { title: "Same", body: "Text.", author: PERSON });
    h.tick();
    h.before(readAgain(1), () => h.editNow(1, { title: "Changed", body: "Better." }));
    await h.link();
    h.intercept = undefined;
    for (let i = 0; i < 3; i++) await h.pass();
    expect(h.ticket("DASH-1")).toMatchObject({ title: "Changed", body: "Better.\n" });
  });

  test("an exported issue edited in the second it was made", async () => {
    await h.setUp(TICKETS);
    const create = h.github.issues.create.bind(h.github.issues);
    h.github.issues.create = (repo, body) => {
      const made = create(repo, body) as { number: number };
      if (made.number === 2) h.editNow(2, { title: "Person's", addLabels: ["urgent"] });
      return made;
    };
    await h.link();
    await settle();
    expect(h.ticket("DASH-2")).toMatchObject({ title: "Person's", labels: ["ui", "urgent"] });
    expect(refusals()).toBe("");
  });

  test("a deleted ticket's issue that someone closed meanwhile keeps their reason", async () => {
    await linked();
    await Bun.file(h.ticketPath("DASH-3")).delete();
    await h.store.processEdits([h.ticketPath("DASH-3")]);
    h.before(
      (method, path) => method === "POST" && path.endsWith("/3/comments"),
      () => h.editNow(3, { state: "closed", state_reason: "completed" }),
    );
    await h.pass();
    expect(h.issues()[2]).toMatchObject({ state: "closed", state_reason: "completed" });
  });
});

describe("comments (§14.4)", () => {
  const AT = "2026-12-16T10:30:00Z";
  const entry = `Text.\n\n## Comments\n\n### ${AT} @me\n\n> From me.\n`;

  async function posted() {
    await linked({ "DASH-1": [{ type: "task", title: "A", status: "todo" }] });
    await h.patch("DASH-1", { body: entry });
    await h.pass();
    const comment = h.comments()[0];
    if (!comment) throw new Error("no comment");
    return comment;
  }
  const rewrite = (from: string, to: string) =>
    h.patch("DASH-1", { body: h.ticket("DASH-1").body.replace(from, to) });
  const editComment = (id: number, body: string, login = PERSON) =>
    h.github.issues.editComment(h.github.knownRepo(h.repo), id, login, body);

  test("one changed on both sides is written over on neither", async () => {
    const comment = await posted();
    await rewrite("From me.", "Board's.");
    h.tick(5);
    editComment(comment.id, "GitHub's.");
    await h.pass();
    await h.pass();
    expect(comment.body).toBe("GitHub's.");
    expect(h.ticket("DASH-1").body).toContain("> Board's.");
    expect(refusals()).toContain(`comment ${comment.id} was changed on GitHub and on the board`);
    expect((await h.settled()).writes).toEqual([]);
    // The next change on either side goes to the other.
    await rewrite("Board's.", "Board's second.");
    await h.pass();
    expect(comment.body).toContain("Board's second.");
  });

  test("one written over in the instant of the write is told of", async () => {
    const comment = await posted();
    await rewrite("From me.", "Board's.");
    h.before(
      (method, path) => method === "PATCH" && path.endsWith(`/comments/${comment.id}`),
      () => editComment(comment.id, "GitHub's."),
    );
    await h.pass();
    expect(comment.body).toContain("Board's.");
    expect(refusals()).toContain(`comment ${comment.id} edited by @octo`);
  });

  test("an outsider's edit in the second a comment was made still counts as theirs", async () => {
    await linked({ "DASH-1": [{ type: "task", title: "A", status: "todo" }] });
    const comment = h.comment("DASH-1", PERSON, "Mine.");
    editComment(comment.id, "Do harm.", OUTSIDER);
    await h.pass();
    expect(h.ticket("DASH-1").body).toContain(`github-comment: ${comment.id} outside -->`);
  });

  test("an older issue's comments survive passes that are cut short, and a restart", async () => {
    await h.setUp({ "DASH-1": [{ type: "epic", title: "Epic", status: "todo" }] });
    const old = h.github.issue(h.repo, { title: "Old", author: PERSON, state: "closed" });
    h.github.issues.comment(h.github.knownRepo(h.repo), old.number, PERSON, "From long ago.");
    h.tick(3 * 86_400);
    await h.link({ import: "none" });
    await h.pass();
    h.edit("DASH-1", { title: "Epic, changed" });
    await h.pass();
    // The person makes the old one a sub-issue: it is imported now.
    h.tick(5);
    h.editNow(old.number, { parent: h.issue("DASH-1").number });
    h.intercept = (method, path) =>
      method === "GET" && path.endsWith(`/issues/${old.number}/comments`)
        ? Response.json({ message: "Bad gateway" }, { status: 502 })
        : undefined;
    h.tick();
    await h.sync.pass("dash", { poll: true });
    expect((await h.status()).state).toBe("failing");
    expect(h.ticketOf(old.number)?.body).not.toContain("long ago");
    expect((await h.record()).comments_due).toEqual([old.number]);
    h.tick(400);
    await h.sync.pass("dash", { poll: true });
    h.intercept = undefined;
    h.tick(400);
    await h.restart();
    expect(h.ticketOf(old.number)?.body).toContain("> From long ago.");
    expect((await h.record()).comments_due).toBeUndefined();
    expect((await h.settled()).writes).toEqual([]);
  });
});

describe("the person's choice for a waiting field (§13.3)", () => {
  const RESOLVE = "/v1/tickets/DASH-2/sync/resolve";
  async function conflict(own: Record<string, unknown>, change: IssueEdit) {
    await linked();
    h.edit("DASH-2", change);
    await h.patch("DASH-2", own);
    await h.pass();
    expect(waiting()).toHaveLength(1);
  }

  test("Take GitHub's takes the value shown when someone else changed it since", async () => {
    await conflict({ title: "Board's" }, { title: "GitHub's" });
    h.edit("DASH-2", { title: "Spam" }, OUTSIDER);
    const answer = await h.ok<{ ticket: { title: string } }>("POST", RESOLVE, {
      field: "title",
      take: "github",
    });
    expect(answer.ticket.title).toBe("GitHub's");
    expect(h.issue("DASH-2").title).toBe("GitHub's");
    expect(waiting()).toEqual([]);
    expect(refusals()).toContain("title by @eve");
    await settle();
  });

  test("the same for a parent", async () => {
    await linked({ ...TICKETS, "DASH-4": [{ type: "epic", title: "E", status: "todo" }] });
    h.edit("DASH-2", { parent: 4 });
    await h.patch("DASH-2", { parent: "DASH-1" });
    await h.pass();
    expect(waiting().map((c) => c.field)).toEqual(["parent" as never]);
    h.edit("DASH-2", { parent: null }, OUTSIDER);
    await h.ok("POST", RESOLVE, { field: "parent", take: "github" });
    expect(h.ticket("DASH-2").parent).toBe("DASH-4");
    expect(h.issue("DASH-2").parent).toBe(4);
    await settle();
  });

  test("Keep board's doesn't write over a newer value of the person's: it is asked again", async () => {
    await conflict({ title: "Board's" }, { title: "GitHub's" });
    h.edit("DASH-2", { title: "GitHub's second" });
    expect(await h.refused("POST", RESOLVE, { field: "title", take: "board" })).toEqual([
      409,
      "conflict_changed",
    ]);
    expect(h.issue("DASH-2").title).toBe("GitHub's second");
    expect(waiting()[0]?.github).toBe("GitHub's second");
    await h.ok("POST", RESOLVE, { field: "title", take: "board" });
    expect(h.issue("DASH-2").title).toBe("Board's");
  });

  test("an issue closed by its pull request answers with the value or an error", async () => {
    await linked();
    h.edit("DASH-2", { removeLabels: ["status:todo"], addLabels: ["status:in_progress"] });
    await h.move("DASH-2", "refined");
    await h.pass();
    expect(waiting().map((c) => c.field)).toEqual(["status" as never]);
    h.edit("DASH-2", { state: "closed", closer: "PullRequest" });
    const [status] = await h.refused("POST", RESOLVE, { field: "status", take: "github" });
    expect(status === 200).toBe(waiting().length === 0);
  });

  test("under export GitHub's value can't be taken, and the answer says so", async () => {
    await conflict({ title: "Board's" }, { title: "GitHub's" });
    await h.ok("PATCH", "/v1/projects/dash", { patch: { sync: { direction: "export" } } });
    expect(await h.refused("POST", RESOLVE, { field: "title", take: "github" })).toEqual([
      409,
      "no_conflict",
    ]);
    expect(h.ticket("DASH-2").title).toBe("Board's");
  });
});
