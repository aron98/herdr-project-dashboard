import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIENT_CONFIG_DEFAULTS } from "@herdr-board/core";
import { type EngineServer, Store, startServer } from "@herdr-board/engine";
import { BoardClient, type ClientIo, type Resource } from "../shared/board-client.js";
import type { Ticket } from "../shared/contract.js";
import {
  buildPatch,
  changesField,
  dependencyGraph,
  duplicateTicketTab,
  editsAfterSave,
  escapeAction,
  fieldText,
  fieldValue,
  historyPath,
  historyText,
  keyFromProps,
  markedTabs,
  pendingEdits,
  problemsAfterEdit,
  runsNewestFirst,
  runText,
  saveProblems,
  shortTime,
  TABS,
  tabFromProps,
  ticketPath,
  ticketViewAffects,
} from "./ticket.js";

const TICKET: Ticket = {
  key: "DASH-4",
  type: "task",
  title: "Inbox count",
  status: "refined",
  parent: "DASH-2",
  depends_on: ["DASH-3"],
  labels: ["area:mods", "node:gpu-box"],
  created: "2026-11-20T10:00:00Z",
  updated: "2026-11-25T10:00:00Z",
  body: "## Description\n\nCount.\n",
};

describe("props", () => {
  test("the tab a toast names, else Details", () => {
    expect(tabFromProps({ ticket: "DASH-4", tab: "review" })).toBe("review");
    expect(tabFromProps({ tab: "runs" })).toBe("runs");
    expect(tabFromProps({ tab: "history" })).toBe("history");
    expect(tabFromProps({ tab: "nonsense" })).toBe("details");
    expect(tabFromProps(null)).toBe("details");
    expect(TABS).toEqual(["details", "dependencies", "review", "runs", "history"]);
  });

  test("the ticket's key", () => {
    expect(keyFromProps({ ticket: "DASH-4" })).toBe("DASH-4");
    expect(keyFromProps({ ticket: "" })).toBeNull();
    expect(keyFromProps({ ticket: 4 })).toBeNull();
    expect(keyFromProps(undefined)).toBeNull();
  });
});

describe("the form", () => {
  test("shows lists joined, the default priority, nothing as empty", () => {
    expect(fieldText(TICKET, "labels")).toBe("area:mods, node:gpu-box");
    expect(fieldText(TICKET, "depends_on")).toBe("DASH-3");
    expect(fieldText(TICKET, "priority")).toBe("3");
    expect(fieldText(TICKET, "risk")).toBe("");
    expect(fieldText(TICKET, "due")).toBe("");
    expect(fieldText(TICKET, "title")).toBe("Inbox count");
  });

  test("reads lists, numbers and empty fields", () => {
    expect(fieldValue("labels", " a b, c ,, ")).toEqual(["a b", "c"]);
    expect(fieldValue("depends_on", "DASH-1, DASH-2 DASH-3")).toEqual([
      "DASH-1",
      "DASH-2",
      "DASH-3",
    ]);
    expect(fieldValue("depends_on", " ")).toBeNull();
    expect(fieldValue("priority", "2")).toBe(2);
    expect(fieldValue("priority", "x")).toBe("x");
    expect(fieldValue("due", "  ")).toBeNull();
    expect(fieldValue("due", " 2026-12-20 ")).toBe("2026-12-20");
    expect(fieldValue("title", "  ")).toBe("");
    expect(fieldValue("body", "  kept  ")).toBe("  kept  ");
  });

  test("the change holds only fields that differ", () => {
    expect(buildPatch(TICKET, {})).toEqual({});
    expect(
      buildPatch(TICKET, {
        title: "Inbox count",
        labels: "area:mods,node:gpu-box",
        priority: "3",
        risk: "",
      }),
    ).toEqual({});
    expect(
      buildPatch(TICKET, {
        title: "Renamed",
        depends_on: "",
        labels: "area:mods",
        priority: "1",
        risk: "high",
        due: "2026-12-20",
        body: "New.\n",
      }),
    ).toEqual({
      title: "Renamed",
      depends_on: null,
      labels: ["area:mods"],
      priority: 1,
      risk: "high",
      due: "2026-12-20",
      body: "New.\n",
    });
    // Clearing a set field.
    expect(buildPatch({ ...TICKET, risk: "low" }, { risk: "" })).toEqual({ risk: null });
    expect(buildPatch(TICKET, { parent: "" })).toEqual({ parent: null });
  });

  test("edits matching the ticket after a reload are dropped", () => {
    const edits = { title: "Renamed", labels: "x" };
    expect(pendingEdits({ ...TICKET, title: "Renamed" }, edits)).toEqual({ labels: "x" });
  });

  test("edits typed while a save is in flight are kept", () => {
    const sent = { title: "Renamed", labels: "x" };
    // Typed during "Saving…": the title again, and the body for the first time.
    const now = { title: "Renamed again", labels: "x", body: "More.\n" };
    expect(editsAfterSave(sent, now)).toEqual({ title: "Renamed again", body: "More.\n" });
    // Nothing typed meanwhile: everything sent is dropped.
    expect(editsAfterSave(sent, { ...sent })).toEqual({});
    // A field typed back to the old text meanwhile: the saved text shows.
    expect(editsAfterSave(sent, { labels: "x" })).toEqual({});
  });

  test("an invalid_ticket's problems go to their fields", () => {
    const error = Object.assign(new Error("DASH-4 is invalid"), {
      status: 400,
      code: "invalid_ticket",
      details: {
        problems: [
          { field: "depends_on", message: "a cycle: DASH-3 → DASH-4 → DASH-3" },
          { field: "due", message: "not a date" },
          { field: "due", message: "also wrong" },
        ],
      },
    });
    const result = saveProblems(error);
    expect(result.fields.get("depends_on")).toEqual(["a cycle: DASH-3 → DASH-4 → DASH-3"]);
    expect(result.fields.get("due")).toEqual(["not a date", "also wrong"]);
    expect(result.message).toBe("Not saved: Depends on, Due have problems");
  });

  test("a problem with one entry of a list goes under the list, naming the entry", () => {
    const error = Object.assign(new Error("the ticket is invalid"), {
      details: {
        problems: [
          { field: "depends_on.1", message: "must look like PREFIX-<n>" },
          { field: "labels.2", message: "duplicate entry a" },
        ],
      },
    });
    const sent = { depends_on: ["DASH-3", "dash-4"] };
    const result = saveProblems(error, sent);
    expect(result.fields.get("depends_on")).toEqual(['"dash-4": must look like PREFIX-<n>']);
    // The change didn't send labels: the entry is named by its place.
    expect(result.fields.get("labels")).toEqual(["entry 3: duplicate entry a"]);
    expect(result.message).toBe("Not saved: Depends on, Labels have problems");
    expect(result.other).toBe(false);
  });

  test("editing a field clears its problems, and only its", () => {
    const problems = new Map([
      ["due", ["not a date"]],
      ["title", ["empty"]],
    ]);
    const left = problemsAfterEdit(problems, "due");
    expect([...(left?.keys() ?? [])]).toEqual(["title"]);
    // The problems of the failed save are kept as they were.
    expect(problems.has("due")).toBe(true);
    expect(problemsAfterEdit(problems, "labels")).toBe(problems);
    expect(problemsAfterEdit(null, "due")).toBeNull();
  });

  test("Esc leaves a field, asks before dropping edits, and closes otherwise", () => {
    // Inside a field it never reaches the close, edits or not.
    expect(escapeAction({ inField: true, dirty: true, asking: false })).toBe("leave-field");
    expect(escapeAction({ inField: true, dirty: false, asking: false })).toBe("leave-field");
    expect(escapeAction({ inField: false, dirty: true, asking: false })).toBe("ask");
    // Esc again while asking keeps the edits.
    expect(escapeAction({ inField: false, dirty: true, asking: true })).toBe("keep-editing");
    expect(escapeAction({ inField: false, dirty: false, asking: false })).toBe("close");
  });

  test("other problems and other errors are said for the whole form", () => {
    const other = saveProblems(
      Object.assign(new Error("invalid"), {
        details: { problems: [{ field: "key", message: "can't change" }, { message: "odd" }] },
      }),
    );
    expect(other.message).toBe("key: can't change; odd");
    expect(other.fields.size).toBe(0);
    expect(other.other).toBe(true);
    expect(saveProblems(new Error("ticket_deleted")).message).toBe("Not saved: ticket_deleted");
  });
});

describe("an edit", () => {
  test("is a change only when it changes what Save sends", () => {
    // Text that stands for the same list, number or value isn't an unsaved change.
    expect(changesField(TICKET, "labels", "area:mods,node:gpu-box")).toBe(false);
    expect(changesField(TICKET, "labels", " area:mods ,  node:gpu-box ")).toBe(false);
    expect(changesField(TICKET, "depends_on", "DASH-3 ")).toBe(false);
    expect(changesField(TICKET, "priority", "3")).toBe(false);
    expect(changesField(TICKET, "title", "Inbox count ")).toBe(false);
    expect(changesField(TICKET, "risk", " ")).toBe(false);
    // A different value is.
    expect(changesField(TICKET, "labels", "area:mods")).toBe(true);
    expect(changesField(TICKET, "depends_on", "DASH-3, DASH-5")).toBe(true);
    expect(changesField(TICKET, "priority", "1")).toBe(true);
    expect(changesField(TICKET, "body", "## Description\n\nCount. \n")).toBe(true);
  });

  test("marks the tab its field is on, also for a problem from the last save", () => {
    expect(markedTabs({}, null)).toEqual(new Set());
    expect(markedTabs({ title: "x" }, null)).toEqual(new Set(["details"]));
    // depends_on is edited on Dependencies, so its tab gets the marker, not Details.
    expect(markedTabs({ depends_on: "DASH-5" }, null)).toEqual(new Set(["dependencies"]));
    expect(markedTabs({ depends_on: "DASH-5", body: "x" }, null)).toEqual(
      new Set(["details", "dependencies"]),
    );
    // Saved from Details with a bad dependency: Dependencies holds the failing field.
    expect(markedTabs({ title: "x" }, new Map([["depends_on", ["a cycle"]]]))).toEqual(
      new Set(["details", "dependencies"]),
    );
    expect(markedTabs({}, new Map([["due", ["not a date"]]]))).toEqual(new Set(["details"]));
  });
});

describe("the live reload", () => {
  const change = (project: string) =>
    ({ kind: "ticket", project, key: "X-1", seq: 1, at: "2026-12-01T00:00:00Z" }) as const;

  test("reloads on any change before the ticket has loaded", () => {
    const affects = ticketViewAffects(() => undefined);
    expect(affects(change("dash"))).toBe(true);
    expect(affects(change("gateway"))).toBe(true);
    expect(affects({ kind: "inbox", seq: 3, at: "x" })).toBe(true);
  });

  test("then only on changes in the ticket's project", () => {
    const affects = ticketViewAffects(() => ({ project: "dash" }));
    expect(affects(change("dash"))).toBe(true);
    expect(affects({ kind: "project", project: "dash", seq: 2, at: "2026-12-01T00:00:00Z" })).toBe(
      true,
    );
    expect(affects(change("gateway"))).toBe(false);
    expect(affects({ kind: "inbox", seq: 3, at: "2026-12-01T00:00:00Z" })).toBe(false);
  });
});

describe("dependencies", () => {
  test("left what it depends on, right what depends on it; what isn't done blocks", () => {
    const graph = dependencyGraph({
      dependencies: [
        { key: "DASH-3", title: "Three", status: "done", done: true },
        { key: "DASH-6", title: "Six", status: "todo", done: false },
        { key: "DASH-99", title: null, status: null, done: false },
      ],
      dependents: [{ key: "DASH-5", title: "Five", status: "refined", done: false }],
    });
    expect(graph.left.map((n) => [n.key, n.state])).toEqual([
      ["DASH-3", "done"],
      ["DASH-6", "open"],
      ["DASH-99", "missing"],
    ]);
    expect(graph.left[2]?.title).toBe("no such ticket");
    expect(graph.right).toEqual([
      { key: "DASH-5", title: "Five", status: "refined", state: "open" },
    ]);
    expect(graph.blocking).toBe(2);
  });
});

describe("history", () => {
  test("what changed and who did it", () => {
    expect(historyText({ at: "x", exact: true, from: null, to: "todo", by: ["manual"] })).toEqual({
      when: "x",
      what: "created in todo",
      who: "manual",
    });
    expect(
      historyText({
        at: "x",
        exact: true,
        from: "todo",
        to: "refined",
        by: ["human", "agent:r-1"],
      }),
    ).toEqual({ when: "x", what: "todo → refined", who: "human, agent:r-1" });
    expect(historyText({ at: "x", exact: true, from: "a", to: "b", by: [] }).who).toBe("unknown");
  });

  test("a time that is only an upper bound reads as at or before it", () => {
    const change = { at: "x", exact: false, from: "a", to: "b", by: [] };
    expect(historyText(change).when).toBe("≤ x");
  });

  test("a short local time", () => {
    const at = new Date(2026, 11, 1, 9, 5);
    expect(shortTime(at.toISOString())).toBe("2026-12-01 09:05");
    expect(shortTime("soon")).toBe("soon");
  });
});

describe("a ticket tab opened again", () => {
  const tab = (id: string, name: string, active = false) => ({ id, name, active });
  const space = (id: string, active: boolean, tabs: ReturnType<typeof tab>[]) => ({
    id,
    active,
    tabs,
  });
  const view = (t: string) => ({ tab: t, mod: "board-ticket" });
  const dup = (
    spaces: Parameters<typeof duplicateTicketTab>[0],
    panes: { tab: string; mod?: string }[],
  ) => duplicateTicketTab(spaces, panes, "DASH-8", "board-ticket");

  test("shows the tab already open and closes the new one", () => {
    const spaces = [
      space("s1", true, [tab("t1", "api"), tab("t2", "DASH-8"), tab("t3", "DASH-8", true)]),
    ];
    expect(dup(spaces, [{ tab: "t1" }, view("t2"), view("t3")])).toEqual({
      keep: "t2",
      close: "t3",
    });
  });

  test("a second toast click while the first tab is shown: the first one stays", () => {
    // Three of them (clicked twice before this ran): the first is kept.
    const spaces = [
      space("s1", true, [tab("t2", "DASH-8"), tab("t3", "DASH-8"), tab("t4", "DASH-8", true)]),
    ];
    expect(dup(spaces, [view("t2"), view("t3"), view("t4")])).toEqual({ keep: "t2", close: "t4" });
  });

  test("leaves the tab alone when nothing duplicates it", () => {
    // The only one.
    expect(
      dup([space("s1", true, [tab("t1", "api"), tab("t3", "DASH-8", true)])], [view("t3")]),
    ).toBeNull();
    // Another ticket's tab is shown.
    expect(
      dup(
        [space("s1", true, [tab("t2", "DASH-8"), tab("t3", "DASH-9", true)])],
        [view("t2"), view("t3")],
      ),
    ).toBeNull();
    // A tab someone named DASH-8 that isn't a ticket view.
    expect(
      dup(
        [space("s1", true, [tab("t2", "DASH-8"), tab("t3", "DASH-8", true)])],
        [{ tab: "t2" }, view("t3")],
      ),
    ).toBeNull();
    // The other one is in another space: closing would leave this space, so keep both.
    expect(
      dup(
        [
          space("s0", false, [tab("t2", "DASH-8", true)]),
          space("s1", true, [tab("t3", "DASH-8", true)]),
        ],
        [view("t2"), view("t3")],
      ),
    ).toBeNull();
    // No space shown.
    expect(dup([space("s1", false, [tab("t3", "DASH-8", true)])], [view("t3")])).toBeNull();
  });
});

// ── Against the engine ────────────────────────────────────────────────────────

const FIXTURE = join(import.meta.dir, "../../test/fixtures/read-api");
const TOKEN = "ticket-test-token-0123456789";

let root: string;
let store: Store;
let server: EngineServer;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "herdr-board-ticket-"));
  await cp(FIXTURE, join(root, "data"), { recursive: true });
  store = await Store.open({ dataDir: join(root, "data"), commitInterval: 3_600_000 });
  server = startServer({ store, humanToken: TOKEN, bind: "127.0.0.1:0" });
  await writeFile(join(root, "token"), TOKEN);
  await writeFile(
    join(root, "client.toml"),
    `url = "${server.url.origin}"\ntoken_file = "~/token"\n`,
  );
});

afterEach(async () => {
  await server.stop();
  await store.close();
  await rm(root, { recursive: true, force: true });
});

/** The dialog's client: requests only, as the person. */
function person(): BoardClient {
  return new BoardClient(
    {
      readTextFile: async (path) => {
        const file = Bun.file(path);
        return (await file.exists()) ? file.text() : null;
      },
      home: () => root,
      fetch: (url, options) => fetch(url, options),
      connectWebSocket: () => Promise.reject(new Error("not used")),
    },
    { defaults: CLIENT_CONFIG_DEFAULTS, configPath: join(root, "client.toml") },
  );
}

type Detail = { ticket: Ticket };
const ticketFile = (key: string) =>
  readFile(join(root, `data/projects/dash/tickets/${key}.md`), "utf8");

describe("the dialog against the engine", () => {
  test("edits round-trip to the ticket file", async () => {
    const client = person();
    const before = (await client.request("GET", ticketPath("DASH-4"))) as Detail;
    const edits = {
      title: "Inbox count, renamed",
      labels: "area:mods, ui",
      risk: "high",
      due: "2026-12-20",
      depends_on: "",
      body: "## Description\n\nNew text.\n",
    };
    const patch = buildPatch(before.ticket, edits);
    const after = (await client.request("PATCH", ticketPath("DASH-4"), patch)) as Detail;
    // Every edit is in the answer: nothing is left pending.
    expect(pendingEdits(after.ticket, edits)).toEqual({});
    const text = await ticketFile("DASH-4");
    expect(text).toContain("title: Inbox count, renamed");
    expect(text).toContain("labels: [area:mods, ui]");
    expect(text).toContain("risk: high");
    expect(text).toContain("due: 2026-12-20");
    expect(text).not.toContain("depends_on");
    expect(text.endsWith("## Description\n\nNew text.\n")).toBe(true);
    // Read again, the form shows what was saved.
    const again = (await client.request("GET", ticketPath("DASH-4"))) as Detail;
    expect(fieldText(again.ticket, "labels")).toBe("area:mods, ui");
    expect(buildPatch(again.ticket, edits)).toEqual({});
  });

  test("the engine's validation problems go to the fields they concern", async () => {
    const client = person();
    const before = (await client.request("GET", ticketPath("DASH-3"))) as Detail;
    const file = await ticketFile("DASH-3");
    const save = async (edits: Record<string, string>) => {
      const patch = buildPatch(before.ticket, edits);
      return saveProblems(
        await client.request("PATCH", ticketPath("DASH-3"), patch).then(
          () => null,
          (e: unknown) => e,
        ),
        patch,
      );
    };
    // DASH-4 depends on DASH-3: the other way round is a cycle.
    const cycle = await save({ depends_on: "DASH-4" });
    expect([...cycle.fields.keys()]).toEqual(["depends_on"]);
    expect(cycle.fields.get("depends_on")?.[0]).toContain("DASH-3 → DASH-4 → DASH-3");
    expect(cycle.message).toBe("Not saved: Depends on has a problem");
    const title = await save({ title: " " });
    expect([...title.fields.keys()]).toEqual(["title"]);
    // A badly typed key: the engine names the entry (depends_on.0), the
    // dialog puts it under Depends on and says which one.
    const key = await save({ depends_on: "dash-4" });
    expect([...key.fields.keys()]).toEqual(["depends_on"]);
    expect(key.fields.get("depends_on")?.[0]).toStartWith('"dash-4": ');
    expect(key.message).toBe("Not saved: Depends on has a problem");
    const labels = await save({ labels: "a, a" });
    expect([...labels.fields.keys()]).toEqual(["labels"]);
    expect(labels.fields.get("labels")?.[0]).toStartWith('"a": ');
    // Nothing was written.
    expect(await ticketFile("DASH-3")).toBe(file);
  });

  test("the history tab's path answers the state changes", async () => {
    const client = person();
    const result = (await client.request("GET", historyPath("DASH-4"))) as {
      history: { from: string | null; to: string }[];
    };
    expect(result.history.at(-1)).toMatchObject({ from: null, to: "refined" });
  });
});

/** The app's side with the change feed: this machine's files, `fetch` and WebSocket. */
const liveIo: ClientIo = {
  readTextFile: async (path) => {
    const file = Bun.file(path);
    return (await file.exists()) ? file.text() : null;
  },
  home: () => root,
  fetch: (url, options) => fetch(url, options),
  connectWebSocket: async (url) => {
    const ws = new WebSocket(url);
    const queue: string[] = [];
    const waiting: Array<{ resolve: (m: string) => void; reject: (e: Error) => void }> = [];
    let closed = false;
    ws.onmessage = (event) => {
      const next = waiting.shift();
      if (next) next.resolve(String(event.data));
      else queue.push(String(event.data));
    };
    ws.onclose = () => {
      closed = true;
      for (const w of waiting.splice(0)) w.reject(new Error("closed"));
    };
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve();
      ws.onerror = () => reject(new Error("can't connect"));
    });
    return {
      read: () => {
        const message = queue.shift();
        if (message !== undefined) return Promise.resolve(message);
        if (closed) return Promise.reject(new Error("closed"));
        return new Promise((resolve, reject) => waiting.push({ resolve, reject }));
      },
      write: async (data) => ws.send(data),
      close: async () => ws.close(),
    };
  },
};

async function until(condition: () => boolean, what: string, timeoutMs: number) {
  const end = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > end) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await Bun.sleep(5);
  }
}

describe("the dialog's live reload against the engine", () => {
  test("reloads when its project changes (a dependency's title), not for another project", async () => {
    const client = new BoardClient(liveIo, {
      defaults: CLIENT_CONFIG_DEFAULTS,
      configPath: join(root, "client.toml"),
      backoffMs: [20],
    });
    type Live = { project: string; dependencies: { key: string; title: string | null }[] };
    const detail: Resource<Live> = client.resource<Live>(ticketPath("DASH-5"), {
      affects: ticketViewAffects(() => detail.data),
    });
    let loads = 0;
    let loadedAt: Date | null = null;
    const running = client.run({
      sleep: (ms) => Bun.sleep(ms),
      notify: () => {
        if (detail.loadedAt !== loadedAt) {
          loadedAt = detail.loadedAt;
          loads++;
        }
      },
    });
    try {
      await until(() => detail.data !== undefined, "the first load", 3000);
      expect(detail.data?.project).toBe("dash");
      const first = loads;

      // Another project: no reload.
      await person().request("PATCH", ticketPath("GW-1"), { title: "Elsewhere" });
      await Bun.sleep(300);
      expect(loads).toBe(first);
      // The same project: DASH-5's dependency, DASH-6, gets a new title.
      await person().request("PATCH", ticketPath("DASH-6"), { title: "Renamed dependency" });
      await until(
        () => detail.data?.dependencies.some((d) => d.title === "Renamed dependency") ?? false,
        "the dependency's new title",
        2000,
      );
      expect(loads).toBe(first + 1);
    } finally {
      await client.stop();
      await running;
    }
  });
});

describe("runs tab", () => {
  const run = {
    id: "r_1",
    kind: "implement" as const,
    project: "dash",
    ticket: "DASH-42",
    profile: "implementer",
    node: "gpu-box",
    terminal: "gpu-box/t7",
    worktree: "/w",
    branch: "board/DASH-42",
    state: "working" as const,
    started_at: "2026-12-01T09:00:00",
    ended_at: null,
  };

  test("a run's line: profile, node, state, start and end", () => {
    expect(runText(run)).toEqual({
      glyph: "●",
      colour: "working",
      what: "implementation · implementer on gpu-box",
      state: "working",
      when: "2026-12-01 09:00",
      note: "",
    });
    const ended = {
      ...run,
      state: "submitted" as const,
      ended_at: "2026-12-01T10:30:00",
      summary: "Did it",
    };
    expect(runText(ended)).toMatchObject({
      glyph: "✓",
      colour: "done",
      when: "2026-12-01 09:00 – 10:30",
      note: "Did it",
    });
    const failed = {
      ...run,
      kind: "review" as const,
      profile: "reviewer",
      state: "failed" as const,
      ended_at: "2026-12-02T08:00:00",
      error: "hc run failed",
    };
    expect(runText(failed)).toMatchObject({
      glyph: "✕",
      colour: "blocked",
      what: "review · reviewer on gpu-box",
      when: "2026-12-01 09:00 – 2026-12-02 08:00",
      note: "hc run failed",
    });
  });

  test("newest first", () => {
    expect(runsNewestFirst({ runs: [{ id: "a" }, { id: "b" }] }).map((r) => r.id)).toEqual([
      "b",
      "a",
    ]);
    expect(runsNewestFirst(undefined)).toEqual([]);
  });
});
