/**
 * What the person changes on the board while the sync writes to GitHub is
 * neither lost nor made twice (§14.4, §14.5): for every write the sync makes,
 * the thing it writes is edited, put back, deleted or moved right before the
 * request reaches GitHub, once GitHub made the change but hasn't answered, and
 * right after the answer; and the engine goes on, is restarted, or is stopped
 * in that very moment. After a few passes both sides agree, nothing is there
 * twice, and no conflict or refusal is told of that didn't happen.
 */
import { describe, expect, test } from "bun:test";
import {
  commentEntries,
  mirroredBody,
  readPostedComment,
  splitHiddenLine,
  type Ticket,
} from "@herdr-board/core";
import { OUTSIDER, PERSON, SyncHarness, type Tickets } from "./harness.test-helpers.ts";

const CASE_MS = 60_000;
const DAY = "2026-12-16";
const AT = "2026-12-16T09:30:00Z";

const entry = (at: string, text: string) => `### ${at}: me\n\n> ${text}\n`;
const inComments = (...entries: string[]) => `Text.\n\n## Comments\n\n${entries.join("\n")}`;

// ── What the person does meanwhile ───────────────────────────────────────────

type Act = (h: SyncHarness, key: string) => Promise<void>;

const patch =
  (fields: Record<string, unknown> | ((ticket: Ticket) => Record<string, unknown>)): Act =>
  async (h, key) => {
    const change = typeof fields === "function" ? fields(h.ticket(key)) : fields;
    await h.ok("PATCH", `/v1/tickets/${key}`, change);
  };
const body = (change: (body: string) => string): Act =>
  patch((ticket) => {
    const next = change(ticket.body);
    if (next === ticket.body) throw new Error("the body isn't changed");
    return { body: next };
  });
const move =
  (to: string): Act =>
  async (h, key) => {
    await h.ok("POST", `/v1/tickets/${key}/transition`, { to });
  };
/** Moved by hand in the ticket's file, where the workflow has no such move. */
const byHand =
  (to: string): Act =>
  async (h, key) => {
    // In the store's queue, so the engine's own write of the file can't undo it.
    await h.store.updateTicket("dash", key, (t) => ({ ...t, status: to }), "manual");
  };
const deleted: Act = async (h, key) => {
  await Bun.file(h.ticketPath(key)).delete();
  await h.store.processEdits([h.ticketPath(key)]);
};
const both =
  (...acts: Act[]): Act =>
  async (h, key) => {
    for (const act of acts) await act(h, key);
  };

/** Of every write: the other fields, the relationships, the state, and the whole ticket. */
const ANY: Record<string, Act> = {
  "its fields changed": patch((t) => ({
    title: "Later",
    body: t.body.replace("Text.", "Text, later."),
    labels: [...(t.labels ?? []), "later"],
  })),
  "moved on": move("refined"),
  cancelled: move("cancelled"),
  "its relationships changed": patch((t) => ({
    parent: "DASH-5",
    depends_on: [...(t.depends_on ?? []), "DASH-6"],
  })),
  deleted,
};

const NEW = "Version one.";
/** Of a write of the comment whose text is `now`. */
const ofEntry = (now: string): Record<string, Act> => ({
  edited: body((b) => b.replace(now, "Version three.")),
  "edited twice": both(
    body((b) => b.replace(now, "Version three.")),
    body((b) => b.replace("Version three.", "Version four.")),
  ),
  "edited and put back": both(
    body((b) => b.replace(now, "Version three.")),
    body((b) => b.replace("Version three.", now)),
  ),
  "deleted from the ticket": body((b) => b.replace(/\n## Comments[\s\S]*$/, "")),
  "deleted and written again": async (h, key) => {
    const { body: was } = h.ticket(key);
    await body((b) => b.replace(/\n## Comments[\s\S]*$/, ""))(h, key);
    await patch({ body: was })(h, key);
  },
  "deleted and rewritten": async (h, key) => {
    const { body: was } = h.ticket(key);
    await body((b) => b.replace(/\n## Comments[\s\S]*$/, ""))(h, key);
    await patch({ body: was.replace(now, "Version three.") })(h, key);
  },
  "moved below a new one": body((b) =>
    b.replace("## Comments\n", `## Comments\n\n${entry(DAY, "Before it.")}`),
  ),
  "given another time": body((b) => b.replace(AT, "2026-12-16T09:45:00Z")),
  "saved from an older text": async (h, key) => {
    // The person's editor had the ticket from before its entry got its id.
    const older = h.ticket(key).body.replace(/ <!-- github-comment: \d+ -->/g, "");
    await patch({ body: older.replace(now, "Version three.") })(h, key);
  },
  "the ticket moved on": move("refined"),
  "the ticket deleted": deleted,
});

// ── The writes ───────────────────────────────────────────────────────────────

interface Write {
  /** The request, by its method and path, or by GraphQL's operation. */
  is: (method: string, path: string, op: string | undefined) => boolean;
  /** The tickets besides the common ones. */
  tickets?: Tickets;
  settings?: (h: SyncHarness) => Record<string, unknown>;
  /** What makes the sync write, once the project is linked; without it, the link itself. */
  start?: (h: SyncHarness) => Promise<void>;
  /** The ticket the write is of. */
  key?: string;
  acts: Record<string, Act>;
}

const request = (method: string, path: RegExp) => (m: string, p: string) =>
  m === method && path.test(p);
const task = (more: Record<string, unknown> = {}, text = "Text.\n") =>
  [{ type: "task", title: "Second", status: "todo", ...more }, text] as [
    Record<string, unknown>,
    string,
  ];
const COMMON: Tickets = {
  "DASH-1": [{ type: "story", title: "First", status: "todo" }, "Text.\n"],
  "DASH-3": [{ type: "epic", title: "Third", status: "todo" }, "Text.\n"],
  "DASH-4": task({ title: "Fourth" }),
  "DASH-5": [{ type: "story", title: "Fifth", status: "todo" }, "Text.\n"],
  "DASH-6": task({ title: "Sixth" }),
};
const K = "DASH-2";
const changed =
  (fields: Record<string, unknown>) =>
  (h: SyncHarness): Promise<void> =>
    h.patch(K, fields);

const STATES = [
  ...["Triage", "To do", "Refined", "In progress", "Agent review", "Human review"],
  ...["Merging", "Done", "Cancelled"],
];
const inProject = (h: SyncHarness): Record<string, unknown> => {
  h.repo = "acme/dash";
  h.github.repo(h.repo, { ownerType: "Organization", issueTypes: ["Story", "Task", "Bug"] });
  h.github.install({
    id: 8,
    account: "acme",
    permissions: { issues: "write", metadata: "read", organization_projects: "write" },
  });
  h.github.issues.project("acme", 3, "Status", STATES);
  return { status: "project", project: "https://github.com/orgs/acme/projects/3" };
};
const created = async (h: SyncHarness): Promise<void> => {
  h.tick(5);
  await h.ok("POST", "/v1/projects/dash/tickets", { type: "task", title: "New", body: "Text.\n" });
};

const WRITES: Record<string, Write> = {
  "an issue made": {
    is: request("POST", /\/issues$/),
    start: created,
    key: "DASH-7",
    acts: ANY,
  },
  "an issue made, of a closed ticket": {
    is: request("PATCH", /\/issues\/\d+$/),
    settings: () => ({ export_closed: true }),
    start: async (h) => {
      await created(h);
      await h.move("DASH-7", "cancelled");
    },
    key: "DASH-7",
    acts: { ...ANY, "moved on": byHand("todo"), cancelled: patch({ risk: "high" }) },
  },
  "the title": {
    is: request("PATCH", /\/issues\/\d+$/),
    start: changed({ title: "Second!" }),
    acts: { ...ANY, "put back": patch({ title: "Second" }) },
  },
  "the body": {
    is: request("PATCH", /\/issues\/\d+$/),
    start: changed({ body: "Text.\n\nMore.\n" }),
    acts: { ...ANY, "put back": patch({ body: "Text.\n" }) },
  },
  "a label added": {
    is: request("POST", /\/labels$/),
    start: changed({ labels: ["ui", "new"] }),
    acts: { ...ANY, "put back": patch({ labels: ["ui"] }), "both off": patch({ labels: [] }) },
  },
  "a label taken off": {
    is: request("DELETE", /\/labels\//),
    start: changed({ labels: [] }),
    acts: { ...ANY, "put back": patch({ labels: ["ui"] }) },
  },
  "the priority": {
    is: request("DELETE", /\/labels\//),
    start: changed({ priority: 1 }),
    acts: { "changed again": patch({ priority: 4 }), "put back": patch({ priority: 2 }), deleted },
  },
  "the state's label": {
    is: request("POST", /\/labels$/),
    start: (h) => h.move(K, "refined"),
    acts: { ...ANY, "moved on": move("in_progress"), "put back": byHand("todo") },
  },
  "the issue closed": {
    is: request("PATCH", /\/issues\/\d+$/),
    start: (h) => h.move(K, "cancelled"),
    acts: { ...ANY, "moved on": byHand("todo"), cancelled: patch({ risk: "high" }) },
  },
  "the parent set": {
    is: request("POST", /\/sub_issues$/),
    start: changed({ parent: "DASH-1" }),
    acts: { ...ANY, "put back": patch({ parent: null }) },
  },
  "the parent taken off": {
    is: request("DELETE", /\/sub_issue$/),
    tickets: { [K]: task({ parent: "DASH-1" }) },
    start: changed({ parent: null }),
    acts: { ...ANY, "put back": patch({ parent: "DASH-1" }) },
  },
  "a blocker added": {
    is: request("POST", /\/blocked_by$/),
    start: changed({ depends_on: ["DASH-4"] }),
    acts: { ...ANY, "put back": patch({ depends_on: [] }) },
  },
  "a blocker taken off": {
    is: request("DELETE", /\/blocked_by\//),
    tickets: { [K]: task({ depends_on: ["DASH-4"] }) },
    start: changed({ depends_on: [] }),
    acts: { ...ANY, "put back": patch({ depends_on: ["DASH-4"] }) },
  },
  "the project's option": {
    is: (_, __, op) => op === "BoardSetProjectField",
    settings: inProject,
    start: (h) => h.move(K, "refined"),
    acts: { ...ANY, "moved on": move("in_progress"), "put back": byHand("todo") },
  },
  "a comment posted": {
    is: request("POST", /\/comments$/),
    start: changed({ body: inComments(entry(AT, NEW)) }),
    acts: { ...ANY, ...ofEntry(NEW) },
  },
  "a comment updated": {
    is: request("PATCH", /\/comments\/\d+$/),
    start: async (h) => {
      await h.patch(K, { body: inComments(entry(AT, NEW)) });
      await h.pass();
      await h.patch(K, { body: h.ticket(K).body.replace(NEW, "Version two.") });
    },
    acts: {
      ...ANY,
      ...ofEntry("Version two."),
      "put back": body((b) => b.replace("Version two.", NEW)),
    },
  },
  "a deleted ticket's comment": {
    is: request("POST", /\/comments$/),
    start: (h) => deleted(h, K),
    acts: {
      "the ticket is back": (h) => restored(h),
      "another one changed": (h) => patch({ title: "Later" })(h, "DASH-1"),
    },
  },
  "a deleted ticket's issue closed": {
    is: request("PATCH", /\/issues\/\d+$/),
    start: (h) => deleted(h, K),
    acts: {
      "the ticket is back": (h) => restored(h),
      "another one changed": (h) => patch({ title: "Later" })(h, "DASH-1"),
    },
  },
  "a new issue's hidden line": {
    is: request("PATCH", /\/issues\/\d+$/),
    start: async (h) => {
      h.opened({ title: "Theirs", body: "Text.", author: OUTSIDER, labels: ["help"] });
    },
    key: "DASH-7",
    acts: { ...ANY, "moved on": byHand("todo") },
  },
  "the link: an issue made": {
    is: request("POST", /\/issues$/),
    key: "DASH-1",
    acts: {
      ...ANY,
      "its relationships changed": patch({ parent: "DASH-3", depends_on: ["DASH-6"] }),
    },
  },
  "the link: a parent set": {
    is: request("POST", /\/sub_issues$/),
    tickets: { [K]: task({ parent: "DASH-1" }) },
    acts: { ...ANY, "put back": patch({ parent: null }) },
  },
  "the link: a blocker added": {
    is: request("POST", /\/blocked_by$/),
    tickets: { [K]: task({ depends_on: ["DASH-4"] }) },
    acts: { ...ANY, "put back": patch({ depends_on: [] }) },
  },
  "the link: an imported issue's hidden line": {
    is: request("PATCH", /\/issues\/\d+$/),
    settings: (h) => {
      h.opened({ title: "Mine", body: "Text.", author: PERSON, labels: ["help"] });
      return {};
    },
    key: "DASH-7",
    acts: { ...ANY, "moved on": byHand("refined") },
  },
};

/** The deleted ticket's file, put back as it was. */
async function restored(h: SyncHarness): Promise<void> {
  await Bun.write(h.ticketPath(K), files.get(h) as string);
  await h.store.processEdits([h.ticketPath(K)]);
}
const files = new WeakMap<SyncHarness, string>();

// ── When, and what the engine does then ──────────────────────────────────────

const WHEN = ["before it reaches GitHub", "before GitHub's answer", "right after the answer"];
const THEN = ["it goes on", "it is restarted", "it stops at once"];

/** Does `act` once around the first request that `is`; answers how to wait for it. */
function meanwhile(
  h: SyncHarness,
  { is }: Write,
  when: string,
  then: string,
  act: () => Promise<void>,
): () => Promise<boolean> {
  let done: Promise<void> | undefined;
  const lost = then === "it stops at once";
  h.around = async ({ method, path, op }, request) => {
    if (done || !is(method, path, op)) return request();
    const stop = () => {
      if (lost) void h.sync.stop();
    };
    if (when === "right after the answer") {
      const answer = await request();
      done = act();
      stop();
      return answer;
    }
    if (when === "before it reaches GitHub") {
      done = act();
      await done;
    }
    const answer = await request();
    if (!done) {
      done = act();
      await done;
    }
    stop();
    if (lost) throw new Error("the engine stopped");
    return answer;
  };
  return async () => {
    await done;
    return done !== undefined;
  };
}

/** Everything that isn't as it should be: none, when the two sides agree. */
function wrong(h: SyncHarness): string[] {
  const problems: string[] = [];
  const same = (what: string, board: unknown, github: unknown) => {
    const [a, b] = [JSON.stringify(board), JSON.stringify(github)];
    if (a !== b) problems.push(`${what}: ${a} on the board, ${b} on GitHub`);
  };
  const issues = h.issues();
  const numberOf = (key: string) => h.ticket(key).external?.number;
  for (const ticket of h.store.tickets("dash")) {
    const { key } = ticket;
    const own = issues.filter((i) => splitHiddenLine(i.body).key === key);
    const issue = own[0];
    if (own.length !== 1 || !issue) {
      problems.push(`${key} has ${own.length} issues`);
      continue;
    }
    same(`${key}'s issue`, ticket.external?.number, issue.number);
    same(`${key}'s title`, ticket.title, issue.title);
    same(
      `${key}'s body`,
      mirroredBody(ticket.body).trim(),
      splitHiddenLine(issue.body).body.trim(),
    );
    const open = !["done", "cancelled"].includes(ticket.status);
    same(`${key}'s state`, open ? "open" : "closed", issue.state);
    const board = h.github.issues.projects[0];
    const named = issue.labels.filter((l) => l.startsWith("status:"));
    if (board) {
      const at = h.github.issues.projectValue(board, issue);
      same(
        `${key}'s option`,
        ticket.status.replace("_", " "),
        at?.toLowerCase().replace("to do", "todo"),
      );
    } else if (named.length > 0 || ticket.status !== "triage" || issue.author !== PERSON) {
      // An issue from before the link gets no state's label until its ticket moves (§14.6).
      same(`${key}'s state's label`, [`status:${ticket.status}`], named);
    }
    const plain = issue.labels.filter((l) => !/^(status|type|priority|risk):/.test(l));
    same(`${key}'s labels`, [...(ticket.labels ?? [])].sort(), plain.sort());
    const prefixed = (prefix: string) => issue.labels.filter((l) => l.startsWith(prefix));
    const { priority = 3, risk } = ticket;
    same(
      `${key}'s priority`,
      priority === 3 ? [] : [`priority:${priority}`],
      prefixed("priority:"),
    );
    same(`${key}'s risk`, risk ? [`risk:${risk}`] : [], prefixed("risk:"));
    same(`${key}'s parent`, ticket.parent ? numberOf(ticket.parent) : null, issue.parent);
    same(
      `${key}'s blockers`,
      (ticket.depends_on ?? []).map((k) => `${h.repo}#${numberOf(k)}`).sort(),
      [...issue.blocked_by].sort(),
    );
    const comments = h.comments().filter((c) => c.issue === issue.number);
    for (const e of commentEntries(ticket.body)) {
      const text = comments
        .filter((c) => c.id === e.github)
        .map((c) => readPostedComment(c.body).text);
      same(`${key}'s entry "${e.text}"`, [e.text], text);
    }
  }
  for (const issue of issues) {
    const { key } = splitHiddenLine(issue.body);
    if (key === undefined) problems.push(`#${issue.number} has no ticket`);
    else if (!h.store.ticket("dash", key)) {
      same(
        `the deleted ${key}'s issue`,
        "closed not_planned",
        `${issue.state} ${issue.state_reason}`,
      );
    }
  }
  for (const kind of ["sync_conflict", "sync_refused", "sync_failed", "sync_unlinked"]) {
    for (const i of h.inbox(kind)) {
      problems.push(`${kind} ${i.ticket}: ${i.reason} ${JSON.stringify(i.conflicts ?? "")}`);
    }
  }
  return problems;
}

/** What the person has on a ticket: the sync adds ids and the link, nothing else. */
const personal = (ticket: Ticket | undefined) => {
  if (!ticket) return undefined;
  const { external: _, updated: __, from_outside: ___, body: text, ...rest } = ticket;
  return { ...rest, body: text.replace(/ <!-- github-comment: \d+ -->/g, "") };
};

async function run(write: Write, act: Act, when: string, then: string): Promise<string[]> {
  const h = await SyncHarness.create();
  try {
    const key = write.key ?? K;
    const link = write.settings?.(h) ?? {};
    await h.setUp({
      ...COMMON,
      [K]: task({ labels: ["ui"], priority: 2 }),
      ...write.tickets,
    });
    files.set(h, "");
    let after: ReturnType<typeof personal>;
    const doIt = async () => {
      await act(h, key);
      after = personal(h.store.ticket("dash", key));
    };
    let happened: () => Promise<boolean>;
    if (write.start) {
      await h.link(link);
      await h.pass();
      files.set(h, await Bun.file(h.ticketPath(K)).text());
      await write.start(h);
      happened = meanwhile(h, write, when, then, doIt);
      h.tick();
      await h.sync.pass("dash", { poll: true });
    } else {
      happened = meanwhile(h, write, when, then, doIt);
      await h.ok("POST", "/v1/projects/dash/sync/link", {
        people: [PERSON],
        confirm: ["sync.people", "sync.repo"],
        ...link,
      });
      for (let i = 0; i < 2000 && !(await happened()); i++) await Bun.sleep(2);
      if (then !== "it stops at once") await h.linked();
    }
    if (!(await happened())) return ["the write was never made"];
    h.around = undefined;
    const expected = after;
    if (then !== "it goes on") {
      h.tick(120);
      await h.restart();
      await h.linked();
    }
    for (let i = 0; i < 4; i++) {
      h.tick(300);
      await h.sync.pass("dash", { poll: true });
    }
    const problems = wrong(h);
    const { writes } = await h.settled();
    if (writes.length > 0) problems.push(`it still writes ${writes.join(", ")}`);
    const now = personal(h.store.ticket("dash", key));
    if (JSON.stringify(now) !== JSON.stringify(expected)) {
      problems.push(`the person's ${JSON.stringify(expected)} became ${JSON.stringify(now)}`);
    }
    // Each entry the person wrote is one comment, whatever became of it.
    const texts = h.comments().map((c) => readPostedComment(c.body).text);
    const wrote = texts.filter((t) => t.startsWith("Version"));
    if (wrote.length > 1) problems.push(`posted more than once: ${JSON.stringify(wrote)}`);
    const goodbyes = h.comments().filter((c) => c.body.includes("was deleted on the board"));
    if (goodbyes.length > 1) problems.push("told twice that the ticket was deleted");
    return problems;
  } finally {
    await h.close();
  }
}

for (const [what, write] of Object.entries(WRITES)) {
  describe(`${what}, and the person's change`, () => {
    for (const when of WHEN) {
      for (const then of THEN) {
        for (const [name, act] of Object.entries(write.acts)) {
          test.concurrent(
            `${name} ${when}; ${then}`,
            async () => expect(await run(write, act, when, then)).toEqual([]),
            CASE_MS,
          );
        }
      }
    }
  });
}

describe("several entries waiting their turn", () => {
  const second = "2026-12-16T09:31:00Z";
  const NEXT: Record<string, [Act, string[]]> = {
    edited: [body((b) => b.replace("Second.", "Second, better.")), ["First.", "Second, better."]],
    deleted: [body((b) => b.slice(0, b.indexOf(`### ${second}`))), ["First."]],
  };
  for (const [name, [act, posted]] of Object.entries(NEXT)) {
    for (const updates of [false, true]) {
      test(`one ${name} while another is ${updates ? "updated" : "posted"} goes out as it is then`, async () => {
        const h = await SyncHarness.create();
        try {
          await h.setUp({ [K]: task() });
          await h.link();
          if (updates) {
            const old = inComments(entry(AT, "Old."), entry(second, "Old, too."));
            await h.patch(K, { body: old });
            await h.pass();
            const now = h.ticket(K).body.replace("Old, too.", "Second.").replace("Old.", "First.");
            await h.patch(K, { body: now });
          } else {
            await h.patch(K, { body: inComments(entry(AT, "First."), entry(second, "Second.")) });
          }
          const from = h.github.requests.length;
          const is = updates
            ? request("PATCH", /\/comments\/\d+$/)
            : request("POST", /\/comments$/);
          let done = false;
          h.around = async ({ method, path }, send) => {
            const answer = await send();
            if (!done && is(method, path)) {
              done = true;
              await act(h, K);
            }
            return answer;
          };
          await h.pass();
          const sent = h.github.requests
            .slice(from)
            .filter((r) => is(r.method, r.path))
            .map((r) => readPostedComment((r.body as { body: string }).body).text);
          expect(sent).toEqual(posted);
          expect((await h.settled()).writes).toEqual([]);
          expect(h.inbox("sync_refused")).toEqual([]);
        } finally {
          await h.close();
        }
      });
    }
  }
});
