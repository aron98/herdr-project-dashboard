/**
 * Every request the sync makes to GitHub, failing once (§14.6): whatever goes
 * wrong with it, the sync takes no "I don't know" for an answer. Once it works
 * again, the board and GitHub are as they would have been without the failure.
 */
import { describe, expect, test } from "bun:test";
import { splitHiddenLine } from "@herdr-board/core";
import { OUTSIDER, PERSON, SyncHarness } from "./harness.test-helpers.ts";

/** Its own board and GitHub for each case: they run at the same time. */
async function withHarness(run: (h: SyncHarness) => Promise<void>): Promise<void> {
  const h = await SyncHarness.create();
  try {
    await run(h);
  } finally {
    await h.close();
  }
}

/** A request by what it asks for, without its numbers. */
function kindOf(method: string, path: string, op?: string): string {
  if (op !== undefined) return op;
  return `${method} ${path
    .replace(/\/labels\/.+$/, "/labels/:name")
    .replace(/\/\d+(?=\/|$)/g, "/:n")
    .replace(/^\/repos\/[^/]+\/[^/]+/, "")}`;
}

/** What may go wrong with a request, as what comes instead of GitHub's answer. */
const FAILURES: Record<string, { acted: boolean; answer: (real?: Response) => unknown }> = {
  "a 502": { acted: false, answer: () => Response.json({ message: "Down" }, { status: 502 }) },
  "no answer": {
    acted: false,
    answer: () => {
      throw new Error("timed out");
    },
  },
  "a rate limit": {
    acted: false,
    answer: () =>
      Response.json(
        { message: "You have exceeded a secondary rate limit." },
        { status: 403, headers: { "retry-after": "60" } },
      ),
  },
  "a 404": { acted: false, answer: () => Response.json({ message: "Not Found" }, { status: 404 }) },
  "a lost answer": {
    acted: true,
    answer: () => {
      throw new Error("the connection broke");
    },
  },
  "an answer cut off": { acted: true, answer: () => new Response('{"id": 1', { status: 200 }) },
  "an empty answer": { acted: true, answer: async (real) => emptied(await real?.json()) },
  "an answer with a part missing": {
    acted: true,
    answer: async (real) => partial(await real?.json(), real),
  },
};

/** Many run at the same time, on a machine that may be busy. */
const CASE_MS = 30_000;

const NO_ANSWER = ["a 502", "no answer", "a rate limit", "a lost answer"];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** An empty list for a list, else an answer without anything in it. */
function emptied(body: unknown): Response {
  if (Array.isArray(body)) return Response.json([]);
  if (!isObject(body) || !isObject(body.data)) return Response.json({});
  const data = Object.entries(body.data).map(([k, v]) => [k, Array.isArray(v) ? [] : {}]);
  return Response.json({ data: Object.fromEntries(data) });
}

/** A list without its last item, else an answer whose last part is `null`. */
function partial(body: unknown, real?: Response): Response {
  const cut = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.slice(0, -1);
    if (!isObject(value)) return value;
    const last = Object.keys(value).at(-1);
    return last === undefined ? value : { ...value, [last]: null };
  };
  if (!isObject(body) || !isObject(body.data)) {
    return Response.json(cut(body), { headers: real?.headers.get("link") ? { link: "" } : {} });
  }
  const data = Object.entries(body.data).map(([k, v]) => [k, cut(v)]);
  return Response.json({ data: Object.fromEntries(data) });
}

/** Lets the first request of `kind` fail; answers whether it came. */
function failOnce(h: SyncHarness, kind: string, failure: keyof typeof FAILURES): () => boolean {
  const { acted, answer } = FAILURES[failure] as (typeof FAILURES)[string];
  let done = false;
  const now = (method: string, path: string, op?: string) => {
    if (done || kindOf(method, path, op) !== kind) return false;
    done = true;
    return true;
  };
  if (acted) h.answered = (m, p, op) => (now(m, p, op) ? (r) => answer(r) as Response : undefined);
  else h.intercept = (m, p, op) => (now(m, p, op) ? (answer() as Response) : undefined);
  return () => done;
}

const entry = (at: string, text: string) => `### ${at}: me\n\n> ${text}\n`;

const STATES = [
  ...["Triage", "To do", "Refined", "In progress", "Agent review", "Human review"],
  ...["Merging", "Done", "Cancelled"],
];

/** An organization's repository, so the sync asks everything it can ask. */
async function organization(h: SyncHarness): Promise<Record<string, unknown>> {
  h.repo = "acme/dash";
  h.github.repo(h.repo, { ownerType: "Organization", issueTypes: ["Task", "Bug"] });
  h.github.install({
    id: 8,
    account: "acme",
    permissions: { issues: "write", metadata: "read", organization_projects: "write" },
  });
  const board = h.github.issues.project("acme", 3, "Status", STATES);
  h.github.issues.addField(board, "Other", ["x"]);
  return { status: "project", project: "https://github.com/orgs/acme/projects/3" };
}

const task = (title: string, more: Record<string, unknown> = {}, body = "Text.\n") =>
  [{ type: "task", title, status: "todo", ...more }, body] as [Record<string, unknown>, string];

const repo = (h: SyncHarness) => h.github.knownRepo(h.repo);

/** Everything both sides have, without times and ids that a later try gives other values. */
function outcome(h: SyncHarness) {
  const comments = h.comments();
  const named = (text: string) =>
    text.replace(/github-comment: (\d+)/g, (_, id) => {
      const at = comments.findIndex((c) => c.id === Number(id));
      const c = comments[at];
      return `github-comment: ${c?.author} ${c?.body.split("\n<!--")[0]}`;
    });
  const board = h.github.issues.projects[0];
  return {
    tickets: h.store
      .tickets("dash")
      .map(({ updated: _, created: __, ...t }) => ({ ...t, body: named(t.body) }))
      .sort((a, b) => (a.key < b.key ? -1 : 1)),
    issues: h
      .issues()
      .filter((i) => !i.gone)
      .map((i) => ({
        number: i.number,
        ticket: splitHiddenLine(i.body).key,
        title: i.title,
        body: i.body,
        state: [i.state, i.state_reason],
        labels: [...i.labels].sort(),
        type: i.issue_type,
        parent: i.parent,
        blocked_by: [...i.blocked_by].sort(),
        option: board && h.github.issues.projectValue(board, i),
      })),
    comments: comments.map((c) => `#${c.issue} ${c.author}: ${c.body}`).sort(),
    inbox: ["sync_refused", "sync_unlinked", "sync_conflict", "sync_failed", "triage"].flatMap(
      (kind) =>
        h
          .inbox(kind)
          .map((i) => ({ kind, ticket: i.ticket, reason: i.reason, conflicts: i.conflicts }))
          .sort((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
    ),
  };
}

/** What the record says of each ticket, without times. */
async function marks(h: SyncHarness) {
  const { tickets, refused, missing, unlinked, exporting, comments_due } = await h.record();
  return {
    tickets: Object.fromEntries(
      Object.entries(tickets).map(([key, b]) => [
        key,
        {
          board: b.board,
          github: b.github,
          left: [...b.left].sort(),
          conflicts: b.conflicts,
          github_only: b.github_only,
          pending: b.pending,
          removed: b.removed,
        },
      ]),
    ),
    refused,
    missing: missing ?? [],
    unlinked: unlinked ?? [],
    exporting: exporting ?? [],
    comments_due: comments_due ?? [],
  };
}

/** Passes until one finds nothing to do; answers the state after the first, which may fail. */
async function settle(h: SyncHarness): Promise<string> {
  h.tick(3700);
  await h.sync.pass("dash", { poll: true });
  const first = (await h.status()).state;
  for (let i = 0; i < 4; i++) {
    h.tick(300);
    await h.sync.pass("dash", { poll: true });
  }
  const { state, error } = await h.status();
  if (state !== "idle") throw new Error(`${state}: ${error}`);
  return first;
}

/** The kinds of request made since `from`. */
const kindsSince = (h: SyncHarness, from: number) => [
  ...new Set(
    h.github.requests
      .slice(from)
      .map((r) =>
        kindOf(
          r.method,
          r.path,
          /(?:query|mutation) (\w+)/.exec((r.body as { query?: string })?.query ?? "")?.[1],
        ),
      ),
  ),
];

/** The entry whose comment both the board's and the outsider's hands are on. */
const AT = "2026-12-16T09:30:00Z";
const inComments = (...entries: string[]) => `Text.\n\n## Comments\n\n${entries.join("\n")}`;

/** A linked project, then changes of every kind on both sides, for one pass to take. */
async function changesBothWays(h: SyncHarness): Promise<void> {
  const settings = await organization(h);
  await h.setUp({
    "DASH-1": [{ type: "epic", title: "Epic", status: "todo" }],
    "DASH-2": [{ type: "story", title: "Story", status: "todo", parent: "DASH-1" }],
    "DASH-3": task(
      "Fields",
      { labels: ["old"], depends_on: ["DASH-4"] },
      "One.\n\nTwo.\n\nThree.\n",
    ),
    "DASH-4": task("Relations", { parent: "DASH-2" }),
    "DASH-5": task("Refused", { priority: 2 }),
    "DASH-6": task("Deleted here"),
    "DASH-7": task("Deleted there"),
    "DASH-8": task("Commented"),
    "DASH-9": task("Moved there"),
  });
  // Closed before the link, so it has no ticket until something needs it.
  h.opened({ title: "Old", body: "Old.", author: PERSON, state: "closed" });
  await h.link(settings);
  const number = (key: string) => h.issue(key).number;
  await h.patch("DASH-8", { body: inComments(entry(AT, "Posted before.")) });
  const theirs = h.comment("DASH-8", PERSON, "Edited by someone else later.");
  await h.pass();
  await h.pass();

  // The board's.
  await h.patch("DASH-3", { title: "Fields!", labels: ["mine"], priority: 1, depends_on: [] });
  await h.patch("DASH-3", { body: "One, here.\n\nTwo.\n\nThree.\n" });
  await h.patch("DASH-4", { parent: null, depends_on: ["DASH-5"] });
  await h.patch("DASH-5", { parent: "DASH-2" });
  await h.move("DASH-2", "cancelled");
  await h.ok("POST", "/v1/projects/dash/tickets", { type: "bug", title: "Exported" });
  await h.patch("DASH-8", {
    body: h
      .ticket("DASH-8")
      .body.replace("Posted before.", "Posted before, better.")
      .concat(`\n${entry("2026-12-16T09:40:00Z", "Not posted yet.")}`),
  });
  await Bun.file(h.ticketPath("DASH-6")).delete();
  await h.store.processEdits([h.ticketPath("DASH-6")]);

  // GitHub's, by the person.
  h.edit("DASH-3", { body: h.issue("DASH-3").body.replace("Three.", "Three, there.") });
  h.edit("DASH-3", { addLabels: ["theirs", "risk:low"], issue_type: "Bug" });
  h.edit("DASH-4", { addBlockedBy: [1] });
  h.edit("DASH-9", { title: "Moved there!", parent: number("DASH-2") });
  const [board] = h.github.issues.projects;
  if (!board) throw new Error("no project");
  h.github.issues.setItem(board, h.issue("DASH-9"), "Status", "Refined", PERSON);
  h.comment("DASH-9", PERSON, "From the person.");
  const mine = h.opened({ title: "Mine", body: "Mine.", author: PERSON, labels: ["priority:1"] });
  h.github.issues.edit(repo(h), mine.number, PERSON, { addBlockedBy: [2] });
  h.github.issues.remove(repo(h), number("DASH-7"));

  // And by an outsider.
  h.edit("DASH-5", { title: "Evil", addLabels: ["evil"], removeLabels: ["priority:2"] }, OUTSIDER);
  h.edit("DASH-5", { addBlockedBy: [number("DASH-9")], parent: number("DASH-1") }, OUTSIDER);
  h.edit("DASH-1", { body: "Evil." }, OUTSIDER);
  h.github.issues.editComment(repo(h), theirs.id, OUTSIDER, "Evil edit.");
  h.comment("DASH-3", OUTSIDER, "Evil comment.");
  const opened = h.opened({
    title: "Theirs",
    body: "Evil issue.",
    author: OUTSIDER,
    labels: ["risk:low", "help"],
    issue_type: "Bug",
  });
  h.github.issues.comment(repo(h), opened.number, OUTSIDER, "And evil.");
}

/** A project with tickets and issues that aren't linked yet. */
async function beforeTheLink(h: SyncHarness): Promise<Record<string, unknown>> {
  const settings = await organization(h);
  h.opened({ title: "Theirs", body: "Evil issue.", author: OUTSIDER, labels: ["help"] });
  h.opened({ title: "Mine", body: "Mine.", author: PERSON, issue_type: "Bug", blocked_by: [1] });
  h.opened({ title: "Matched", body: "Text.\n\n<!-- herdr-board: DASH-3 -->", author: PERSON });
  h.github.issues.comment(repo(h), 1, OUTSIDER, "Evil comment.");
  await h.setUp({
    "DASH-1": [{ type: "epic", title: "Epic", status: "todo" }],
    "DASH-2": [{ type: "story", title: "Story", status: "todo", parent: "DASH-1" }],
    "DASH-3": task("Matched", { depends_on: ["DASH-2"] }),
    "DASH-4": task("Done", { status: "done", parent: "DASH-2" }),
  });
  return { ...settings, export_closed: true };
}

/** Both of them, new tickets by their issue: which is made first is no matter. */
async function result(h: SyncHarness): Promise<unknown> {
  let text = JSON.stringify({ outcome: outcome(h), marks: await marks(h) });
  for (const { key, external } of h.store.tickets("dash")) {
    if (external?.adapter === "github")
      text = text.replace(new RegExp(`${key}(?!\\d)`, "g"), `ticket of #${external.number}`);
  }
  const all = JSON.parse(text);
  all.outcome.tickets.sort((a: { key: string }, b: { key: string }) => (a.key < b.key ? -1 : 1));
  return all;
}

/** Compares every kind's failure with the run without one. */
function table(
  what: string,
  kinds: readonly string[],
  run: (h: SyncHarness, fail: () => void) => Promise<string>,
) {
  describe(what, () => {
    let good: unknown;

    test("asks GitHub for exactly these", () =>
      withHarness(async (h) => {
        let from = 0;
        const state = await run(h, () => {
          from = h.github.requests.length;
        });
        expect(state).toBe("idle");
        good = await result(h);
        expect(kindsSince(h, from).sort()).toEqual([...kinds].sort());
      }));

    for (const kind of kinds) {
      for (const failure of Object.keys(FAILURES)) {
        test.concurrent(
          `${kind}: ${failure}`,
          () =>
            withHarness(async (h) => {
              let failed = () => false;
              const state = await run(h, () => {
                failed = failOnce(h, kind, failure);
              });
              expect(failed()).toBe(true);
              // Never silent: a failure without any answer shows until the next good pass.
              if (NO_ANSWER.includes(failure)) expect(["failing", "waiting"]).toContain(state);
              expect(await result(h)).toEqual(good as never);
            }),
          CASE_MS,
        );
      }
    }
  });
}

/** What such a pass asks GitHub: a new request of the sync belongs here too. */
const OF_A_PASS = [
  "BoardAddProjectItem",
  "BoardCommentEdits",
  "BoardIssueDetails",
  "BoardIssueSweep",
  "BoardIssueTypes",
  "BoardNewestComments",
  "BoardOrgProject",
  "BoardProjectItemOption",
  "BoardProjectItems",
  "BoardSetProjectField",
  "DELETE /issues/:n/dependencies/blocked_by/:n",
  "DELETE /issues/:n/labels/:name",
  "DELETE /issues/:n/sub_issue",
  "GET ",
  "GET /app",
  "GET /installation",
  "GET /issues",
  "GET /issues/:n",
  "GET /issues/:n/comments",
  "GET /issues/comments",
  "GET /issues/comments/:n",
  "PATCH /issues/:n",
  "PATCH /issues/comments/:n",
  "POST /app/installations/:n/access_tokens",
  "POST /issues",
  "POST /issues/:n/comments",
  "POST /issues/:n/dependencies/blocked_by",
  "POST /issues/:n/labels",
  "POST /issues/:n/sub_issues",
];

table("a pass", OF_A_PASS, async (h, fail) => {
  await changesBothWays(h);
  fail();
  return await settle(h);
});

/** What a link asks GitHub, up to the first pass that finds nothing to do. */
const OF_A_LINK = [
  "BoardAddProjectItem",
  "BoardCommentEdits",
  "BoardIssueDetails",
  "BoardIssueSweep",
  "BoardIssueTypes",
  "BoardNewestIssues",
  "BoardOrgProject",
  "BoardProjectItems",
  "BoardSetProjectField",
  "GET ",
  "GET /app",
  "GET /installation",
  "GET /issues",
  "GET /issues/:n",
  "GET /issues/comments",
  "PATCH /issues/:n",
  "POST /app/installations/:n/access_tokens",
  "POST /issues",
  "POST /issues/:n/dependencies/blocked_by",
  "POST /issues/:n/sub_issues",
];

table("a link", OF_A_LINK, async (h, fail) => {
  const settings = await beforeTheLink(h);
  fail();
  const refused = await h.link(settings).then(
    () => false,
    () => true,
  );
  const { state } = await h.status();
  if (refused && state !== "failing") {
    // Before anything was linked: the person sees why, and tries again.
    await h.link(settings);
  } else if (state !== "idle") {
    // Half done: it goes on by itself, here with the engine's next start.
    h.tick(70);
    await h.restart();
    await h.linked();
  }
  const then = await settle(h);
  if (refused) return "failing";
  return state === "idle" ? then : state;
});

/** What finds out what became of an export whose answer never came. */
const OF_A_LOST_EXPORT = [
  "BoardIssueDetails",
  "BoardIssueSweep",
  "BoardNewestComments",
  "BoardNewestIssues",
  "GET ",
  "GET /app",
  "GET /installation",
  "GET /issues",
  "GET /issues/:n",
  "GET /issues/:n/comments",
  "GET /issues/comments",
  "POST /app/installations/:n/access_tokens",
];

table("the pass after an export whose answer was lost", OF_A_LOST_EXPORT, async (h, fail) => {
  await h.setUp({ "DASH-1": task("First") });
  await h.link();
  await h.pass();
  await h.ok("POST", "/v1/projects/dash/tickets", { type: "task", title: "Second" });
  h.loseAnswer = (method, path) => method === "POST" && path.endsWith("/issues");
  h.tick();
  await h.sync.pass("dash", { poll: true });
  h.loseAnswer = undefined;
  fail();
  const state = await settle(h);
  expect(h.issues().map((i) => i.title)).toEqual(["First", "Second"]);
  return state;
});

describe("the App must be known (§14.6)", () => {
  /** `GET /app` fails until it is let go. */
  const appIsDown = (h: SyncHarness) => {
    h.intercept = (method, path) =>
      method === "GET" && path === "/app" ? Response.json({}, { status: 502 }) : undefined;
  };

  test("a pass without it fails, writes nothing, and asks again at the next", () =>
    withHarness(async (h) => {
      await h.setUp({ "DASH-1": task("First") });
      await h.link();
      await h.patch("DASH-1", { body: inComments(entry(AT, "Use the blue button.")) });
      await h.pass();
      await h.pass();
      const { body } = h.ticket("DASH-1");
      const comments = h.comments();
      expect(comments).toHaveLength(1);

      appIsDown(h);
      h.tick(3700);
      await h.ok("POST", "/v1/projects/dash/tickets", { type: "task", title: "Second" });
      const before = h.github.requests.length;
      for (let i = 0; i < 2; i++) {
        h.tick(130);
        await h.sync.pass("dash", { poll: true });
        const { state, error } = await h.status();
        expect([state, error]).toEqual(["failing", expect.stringContaining("502")]);
      }
      expect(h.inbox("sync_failed")).toHaveLength(1);
      expect(
        h.github.requests
          .slice(before)
          .filter((r) => r.method !== "GET" && !/graphql|access_tokens/.test(r.path)),
      ).toEqual([]);
      expect(h.ticket("DASH-1").body).toBe(body);

      // The failure isn't kept: the very next pass goes on.
      h.intercept = undefined;
      h.tick(300);
      await h.pass();
      await h.pass();
      expect((await h.status()).state).toBe("idle");
      expect(h.inbox("sync_failed")).toEqual([]);
      expect(h.ticket("DASH-1").body).toBe(body);
      expect(h.comments()).toEqual(comments);
      expect(h.issues().map((i) => i.title)).toEqual(["First", "Second"]);
    }));

  test("an export whose answer was lost isn't made again without it", () =>
    withHarness(async (h) => {
      await h.setUp({ "DASH-1": task("First") });
      await h.link();
      await h.ok("POST", "/v1/projects/dash/tickets", { type: "task", title: "Second" });
      h.loseAnswer = (method, path) => method === "POST" && path.endsWith("/issues");
      h.tick();
      await h.sync.pass("dash", { poll: true });
      h.loseAnswer = undefined;
      appIsDown(h);
      h.tick(3700);
      await h.sync.pass("dash", { poll: true });
      expect((await h.status()).state).toBe("failing");
      h.intercept = undefined;
      await settle(h);
      expect(h.issues().map((i) => i.title)).toEqual(["First", "Second"]);
      expect(h.store.tickets("dash")).toHaveLength(2);
      expect(h.ticket("DASH-2").from_outside).toBeUndefined();
    }));

  test("a link without it is refused, and links nothing", () =>
    withHarness(async (h) => {
      await h.setUp({ "DASH-1": task("First") });
      appIsDown(h);
      await expect(h.link()).rejects.toThrow("502");
      expect(h.issues()).toEqual([]);
      expect(h.ticket("DASH-1").external).toBeUndefined();
      h.intercept = undefined;
      await h.link();
      expect(h.issues().map((i) => i.title)).toEqual(["First"]);
    }));
});

test("an import cut short is finished after a restart, and nothing of it is judged as a change", () =>
  withHarness(async (h) => {
    await h.setUp({});
    await h.link();
    await h.pass();
    const issue = h.opened({
      title: "Theirs",
      body: "Evil issue.",
      author: OUTSIDER,
      labels: ["risk:low", "help"],
    });
    h.intercept = (method) =>
      method === "DELETE" ? Response.json({}, { status: 502 }) : undefined;
    h.tick();
    await h.sync.pass("dash", { poll: true });
    expect((await h.status()).state).toBe("failing");
    expect(issue.labels).toContain("help");
    const key = h.ticketOf(issue.number)?.key as string;
    expect((await h.base(key)).importing).toBeDefined();

    h.intercept = undefined;
    h.tick(300);
    await h.restart();
    await settle(h);
    expect((await h.base(key)).importing).toBeUndefined();
    expect(issue.labels.filter((l) => !l.startsWith("status:"))).toEqual([]);
    expect(h.ticket(key).labels ?? []).toEqual([]);
    expect(h.inbox("sync_refused")).toEqual([]);
  }));
