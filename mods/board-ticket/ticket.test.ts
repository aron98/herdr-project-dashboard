import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLIENT_CONFIG_DEFAULTS } from "@herdr-board/core";
import { type EngineServer, Store, startServer } from "@herdr-board/engine";
import { FakeRuntime } from "../../test/fake-runtime/runtime.ts";
import { BoardClient, type ClientIo, type Resource } from "../shared/board-client.js";
import type { Ticket } from "../shared/contract.js";
import {
  buildPatch,
  decisionClick,
  decisionLines,
  decisionMessage,
  decisionNotice,
  decisionPath,
  decisionRequest,
  diffCommand,
  duplicateTicketTab,
  escapeAction,
  fieldText,
  historyPath,
  inActiveState,
  keyFromProps,
  latestImplementationRun,
  pendingEdits,
  reviewRounds,
  runActionDone,
  runActionFailed,
  runActionPath,
  runsNewestFirst,
  runTabActions,
  runTabOffer,
  saveProblems,
  TABS,
  tabFromProps,
  takesDecision,
  ticketDetailAffects,
  ticketPath,
  ticketViewAffects,
  workflowPath,
} from "./ticket.js";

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

describe("Esc", () => {
  test("leaves a field, asks before dropping edits, and closes otherwise", () => {
    // Inside a field it never reaches the close, edits or not.
    expect(escapeAction({ inField: true, dirty: true, asking: false })).toBe("leave-field");
    expect(escapeAction({ inField: true, dirty: false, asking: false })).toBe("leave-field");
    expect(escapeAction({ inField: false, dirty: true, asking: false })).toBe("ask");
    // Esc again while asking keeps the edits.
    expect(escapeAction({ inField: false, dirty: true, asking: true })).toBe("keep-editing");
    expect(escapeAction({ inField: false, dirty: false, asking: false })).toBe("close");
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

  test("the ticket itself reloads on inbox changes too: its node_warning is a notice (§7.3)", () => {
    const affects = ticketDetailAffects(() => ({ project: "dash" }));
    expect(affects({ kind: "inbox", seq: 3, at: "2026-12-01T00:00:00Z" })).toBe(true);
    expect(affects(change("dash"))).toBe(true);
    expect(affects(change("gateway"))).toBe(false);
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
  // Run actions need a node runtime; the fixture's terminals aren't in it,
  // so ending an agent finds it gone already.
  server = startServer({
    store,
    humanToken: TOKEN,
    runtime: new FakeRuntime(),
    bind: "127.0.0.1:0",
  });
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

describe("review tab", () => {
  describe("Diff", () => {
    const base = {
      kind: "implement" as const,
      project: "dash",
      ticket: "DASH-42",
      profile: "implementer",
      node: "gpu-box",
      terminal: "gpu-box/t7",
      branch: "board/DASH-42",
      state: "submitted" as const,
      ended_at: "2026-12-01T11:00:00",
    };
    const runs = [
      { ...base, id: "r_1", worktree: "/wt/DASH-42", started_at: "2026-12-01T09:00:00" },
      {
        ...base,
        id: "r_rev_2",
        kind: "review" as const,
        worktree: "/wt/DASH-42-review",
        started_at: "2026-12-01T11:10:00",
      },
    ];
    const round = { run: "r_rev_2", base: "3f2c1a0", head: "9e8d7b6" };
    const none = { terminals: [], panes: [], spaces: [] };

    test("git diff of the round's commits in the review run's worktree", () => {
      expect(diffCommand("DASH-42", round, runs, none)).toEqual({
        ok: true,
        command: {
          name: "tab.new",
          args: {
            name: "DASH-42 diff",
            folder: "/wt/DASH-42-review",
            argv: ["git", "diff", "3f2c1a0", "9e8d7b6"],
          },
        },
      });
    });

    test("in the space where the app shows the ticket's runs (their machine)", () => {
      const app = {
        terminals: [{ address: "gpu-box/t7", labels: { "board.ticket": "DASH-42" } }],
        panes: [{ terminal: "gpu-box/t7", tab: "gpu-box/tab2" }],
        spaces: [
          { id: "s1", tabs: [{ id: "t1" }] },
          { id: "gpu-box/s4", tabs: [{ id: "gpu-box/tab2" }] },
        ],
      };
      const result = diffCommand("DASH-42", round, runs, app);
      expect(result.ok && result.command.args.space).toBe("gpu-box/s4");
    });

    test("the implementation run's worktree without the review run; none without either", () => {
      const result = diffCommand("DASH-42", { ...round, run: "r_gone" }, runs, none);
      expect(result.ok && result.command.args.folder).toBe("/wt/DASH-42");
      expect(diffCommand("DASH-42", round, [], none)).toEqual({
        ok: false,
        reason: "No worktree of this ticket is known.",
      });
    });
  });
});

describe("decisions", () => {
  test("Cancel asks first; asked, it is sent; the others are sent at once", () => {
    expect(decisionClick("cancel", false)).toBe("confirm");
    expect(decisionClick("cancel", true)).toBe("send");
    expect(decisionClick("approve", false)).toBe("send");
    expect(decisionClick("changes", false)).toBe("send");
  });

  test("Request changes promises a rework run only when one can start", () => {
    expect(decisionMessage("changes", null, "in_progress")).toEqual({
      text: "Changes requested (now in_progress). The dispatcher starts a rework run when it can.",
      error: false,
    });
    expect(decisionMessage("changes", null, "in_progress", "never").text).toBe(
      "Changes requested (now in_progress). No rework run starts: the ticket is set to agent: never.",
    );
    expect(decisionMessage("approve", null, "done").text).toBe("Approved (now done)");
  });

  test("the buttons are offered only in a review state, once the workflow is known", () => {
    const view = {
      workflow: {
        states: [
          { id: "in_progress", category: "active" },
          { id: "human_review", category: "review" },
        ],
      },
    };
    expect(takesDecision(view, "human_review")).toBe(true);
    expect(takesDecision(view, "in_progress")).toBe(false);
    expect(takesDecision(view, "gone")).toBe(false);
    expect(takesDecision(undefined, "human_review")).toBeNull();
    expect(takesDecision(view, undefined)).toBeNull();
    // The Runs tab offers Restart and Take over only in an active state (§7.8).
    expect(inActiveState(view, "in_progress")).toBe(true);
    expect(inActiveState(view, "human_review")).toBe(false);
    expect(inActiveState(undefined, "in_progress")).toBeNull();
    expect(workflowPath("a b")).toBe("/v1/projects/a%20b/workflow");
  });

  test("the decision box shows only in a review state; otherwise the tab says why", () => {
    const view = {
      workflow: {
        states: [
          { id: "in_progress", category: "active" },
          { id: "human_review", category: "review" },
        ],
      },
    };
    expect(decisionNotice(view, "human_review")).toBeNull();
    expect(decisionNotice(view, "in_progress")).toBe(
      "Approve, Request changes and Cancel apply while the ticket waits for a review; it is in in_progress.",
    );
    expect(decisionNotice(undefined, "human_review")).toBe("Loading the project's workflow…");
    expect(decisionNotice(undefined, "human_review", { message: "Engine unreachable" })).toBe(
      "Engine unreachable. Approve, Request changes and Cancel show once the project's workflow loads.",
    );
  });
});

describe("the review tab against the engine", () => {
  test("lists the rounds, and Request changes moves the ticket back with the comment", async () => {
    const client = person();
    const before = await client.request("GET", ticketPath("DASH-7"));
    const workflow = await client.request("GET", workflowPath("dash"));
    expect(takesDecision(workflow as never, (before as Detail).ticket.status)).toBe(true);
    expect(reviewRounds(before).map((r) => [r.round, r.verdict])).toEqual([[1, "pass"]]);
    const request = decisionRequest("changes", "Name the setting after the spec.");
    if (!request.ok) throw new Error(request.message);
    const after = (await client.request("POST", decisionPath("DASH-7"), request.body)) as Detail;
    expect(after.ticket.status).toBe("in_progress");
    expect(takesDecision(workflow as never, after.ticket.status)).toBe(false);
    expect(decisionLines(after)).toMatchObject([
      { what: "Changes requested after round 1", comment: "Name the setting after the spec." },
    ]);
    // Not in review any more: the engine refuses, and says why.
    const refused = await client
      .request("POST", decisionPath("DASH-7"), { decision: "approve" })
      .then(
        () => null,
        (e: unknown) => e,
      );
    expect(decisionMessage("approve", refused).text).toContain("isn't waiting for a review");
  });
});

describe("the runs tab's actions against the engine", () => {
  test("the latest implementation run offers them; cancelled, it offers none", async () => {
    const client = person();
    const runs = runsNewestFirst(await client.request("GET", "/v1/tickets/DASH-11/runs"));
    const latest = latestImplementationRun(runs);
    if (!latest) throw new Error("the fixture has a run of DASH-11");
    const detail = (await client.request("GET", "/v1/tickets/DASH-11")) as {
      project: string;
      ticket: { status: string };
    };
    const view = await client.request("GET", workflowPath(detail.project));
    expect(inActiveState(view as never, detail.ticket.status)).toBe(true);
    expect(runTabActions(latest, latest, true)).toEqual(["restart", "take-over", "cancel"]);
    // Until the workflow has loaded, the actions wait.
    expect(runTabOffer(latest, latest, inActiveState(null, detail.ticket.status))).toMatchObject({
      actions: [],
      note: "Loading the project's workflow…",
    });
    const answer = await client.request("POST", runActionPath(latest.id, "cancel"));
    expect(runActionDone("cancel", "DASH-11", answer)).toEqual({
      text: "Cancelled the run of DASH-11.",
      error: false,
    });
    const after = runsNewestFirst(await client.request("GET", "/v1/tickets/DASH-11/runs"));
    const now = after.find((r) => r.id === latest.id);
    expect(now?.state).toBe("cancelled");
    expect(
      runTabActions(now as NonNullable<typeof now>, latestImplementationRun(after), true),
    ).toEqual([]);
  });

  test("a workflow that can't be loaded: only Cancel run, and why", async () => {
    const client = person();
    const runs = runsNewestFirst(await client.request("GET", "/v1/tickets/DASH-11/runs"));
    const latest = latestImplementationRun(runs);
    if (!latest) throw new Error("the fixture has a run of DASH-11");
    const failure = await client.request("GET", workflowPath("no-such-project")).then(
      () => null,
      (e: unknown) => e as Error,
    );
    if (failure === null) throw new Error("the workflow of a missing project loaded");
    const offer = runTabOffer(latest, latest, inActiveState(null, "in_progress"), failure.message);
    expect(offer.actions).toEqual(["cancel"]);
    expect(offer.error).toBe(true);
    expect(offer.note).toEndWith("Restart and Take over show once the project's workflow loads.");
    expect(offer.note).toContain(failure.message.replace(/[.!?]$/, ""));
  });

  test("a refusal says why", async () => {
    const client = person();
    const runs = runsNewestFirst(await client.request("GET", "/v1/tickets/DASH-11/runs"));
    const id = latestImplementationRun(runs)?.id as string;
    await client.request("POST", runActionPath(id, "cancel"));
    const refused = await client.request("POST", runActionPath(id, "cancel")).then(
      () => null,
      (e: unknown) => e,
    );
    expect(refused).toMatchObject({ status: 409, code: "not_cancellable" });
    expect(runActionFailed("cancel", "DASH-11", refused).text).toStartWith(
      "Couldn't cancel the run of DASH-11: the run is already over.",
    );
  });
});
