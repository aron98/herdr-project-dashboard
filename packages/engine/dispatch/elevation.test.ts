/**
 * The person's sign-off of a ticket's elevation (§7.12): the ticket waits
 * with an `elevation` item, an approval holds for its next run only, a
 * refusal takes the sets from the ticket, an agent's request ends its run
 * and continues it once approved, a restart is a sign-off of its own, and
 * a grant never outlives the sandbox. A temporary data folder and the fake
 * runtime in place of herdr-core.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentProfile, GlobalConfig, Project, Run, Ticket } from "@herdr-board/core";
import { type ExecHandler, FakeRuntime } from "../../../test/fake-runtime/runtime.ts";
import { NodesService } from "../nodes/service.ts";
import { Topology } from "../nodes/topology.ts";
import { OMAC_CHECK } from "../sandbox/omac.ts";
import { Store } from "../store/store.ts";
import { removeDir, tempDir } from "../store/test-support.test-helpers.ts";
import { inboxEntries, inboxItems } from "../views/inbox.ts";
import { ticketDetail } from "../views/tickets.ts";
import { cancelRun, RunActionError, takeOver } from "./actions.ts";
import { Dispatcher } from "./dispatcher.ts";
import { approveSets, ElevationError, refuseSets, requestSets } from "./elevation.ts";
import { plainGit } from "./git.ts";
import type { StartRunResult } from "./start.ts";

const NOW = new Date("2026-12-18T12:00:00Z");
/** Moves on a second at each read, so a run never ties with the one before it. */
let clock = NOW.getTime();
const now = () => {
  clock += 1000;
  return new Date(clock);
};
const topology = Topology.fromConfig({
  nodes: { self: { roles: ["control", "worker"], capabilities: ["omac"] } },
});

const omac: AgentProfile = { argv: ["claude"], sandbox: "omac" };
const SETS: GlobalConfig["permissions"] = {
  registries: { description: "Package registries", network: ["registry.npmjs.org"] },
  mail: { description: "Send mail", network: ["mail.example.com"] },
  gpu: { description: "The GPU", requires: ["gpu"] },
  push: { description: "Push", git_push: true },
};
const GLOBAL: GlobalConfig = {
  nodes: { self: { roles: ["control", "worker"], capabilities: ["omac"] } },
  agents: { implementer: omac, reviewer: omac, planner: omac, chat: omac },
  permissions: SETS,
};

let dir: string;
let configDir: string;
let store: Store;
let runtime: FakeRuntime;

const answers: ExecHandler = (_node, argv) => {
  const line = plainGit(argv).join(" ");
  if (argv[3] === OMAC_CHECK) {
    return {
      stdout:
        "omac_herdr_path=/home/dev/.local/bin/omac-herdr\nomac_herdr_version=0.5.0\nomac_herdr_sandbox_profile=yes\nomac_profile=yes\nboard_bridge=yes\n",
    };
  }
  if (argv.length === 3 && argv[2]?.includes("$HOME")) return { stdout: "/home/dev" };
  const commit = /(\S+)\^\{commit\}/.exec(line)?.[1];
  if (commit !== undefined) {
    return { stdout: `${commit.startsWith("refs/") ? "9e8d7b6" : commit}\n` };
  }
  if (line.includes("merge-base")) return { stdout: "3f2c1a0\n" };
  if (line.includes("rev-parse refs/heads/board/")) return { stdout: "9e8d7b6\n" };
  if (line.includes("rev-parse --verify")) return { code: 1 };
  if (line.includes("rev-list --count")) return { stdout: "1\n" };
  return {};
};

beforeEach(async () => {
  clock = NOW.getTime();
  dir = await tempDir();
  configDir = await tempDir();
  runtime = new FakeRuntime({ topology })
    .onExec(answers)
    .program("omac-herdr", { start: (agent) => void agent.status("idle") });
});
afterEach(async () => {
  await store?.close();
  await removeDir(dir);
  await removeDir(configDir);
});

async function open(
  tickets: Record<string, string[]>,
  options: { project?: string; repo?: string; global?: GlobalConfig } = {},
): Promise<void> {
  await mkdir(join(dir, "projects/dash/tickets"), { recursive: true });
  await writeFile(
    join(dir, "projects/dash/project.toml"),
    `name = "Dashboard"\nkey_prefix = "DASH"\nrepo = "${options.repo ?? "git@example.com:example/dash.git"}"\nbase_branch = "main"\n${options.project ?? ""}`,
  );
  for (const [key, fields] of Object.entries(tickets)) {
    await writeFile(
      join(dir, `projects/dash/tickets/${key}.md`),
      [
        "---",
        `key: ${key}`,
        "type: task",
        `title: Ticket ${key}`,
        ...(fields.some((f) => f.startsWith("status:")) ? [] : ["status: refined"]),
        ...fields,
        "created: 2026-11-30T10:00:00Z",
        "updated: 2026-11-30T10:00:00Z",
        "---",
        "Do it.",
        "",
      ].join("\n"),
    );
  }
  await load(options.global);
}

async function load(global: GlobalConfig = GLOBAL): Promise<void> {
  store = await Store.open({ dataDir: dir, global, watch: false });
}

const errors: unknown[] = [];
function dispatcher(): Dispatcher {
  errors.length = 0;
  return new Dispatcher({
    store,
    runtime,
    nodes: new NodesService(topology, runtime, { now }),
    configDir,
    engineUrl: "http://127.0.0.1:7420",
    now,
    onError: (error) => errors.push(error),
    delivery: { timeoutMs: 200 },
  });
}

const project = () => store.project("dash") as Project;
const ticket = (key = "DASH-1") => store.ticket("dash", key) as Ticket;
const approve = (sets?: string[]) => approveSets(store, project(), ticket(), sets, NOW);
const refuse = (sets?: string[]) => refuseSets(store, project(), ticket(), sets, NOW);
const items = () => inboxItems(store, NOW).map((i) => [i.kind, i.ticket, i.reason]);
/** The sets the inbox's `elevation` item lists; its Approve and Refuse send these. */
const asked = () =>
  inboxEntries(inboxItems(store, NOW), store, NOW)
    .find((i) => i.kind === "elevation")
    ?.elevation?.sets.map((s) => s.set);
const grant = () => store.grants.get("dash", "DASH-1");
const grantsFile = async () =>
  JSON.parse(await readFile(join(dir, "runtime/grants.json"), "utf8")) as unknown;

/** The task typed into the run's terminal, once it is delivered. */
async function taskOf(result: StartRunResult): Promise<string> {
  if (!result.started) throw new Error("the run didn't start");
  await result.delivered;
  return runtime
    .callsOf("send")
    .filter((c) => c.terminal === result.run.terminal)
    .map((c) => c.text)
    .join("");
}

async function codeOf(action: Promise<unknown>): Promise<string> {
  const error = await action.then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof ElevationError) && !(error instanceof RunActionError)) throw error;
  return error.code;
}

const MAIL = ["permissions:", "  - { set: mail, by: 'agent:r_old', reason: Mail the notes }"];

/** DASH-1's first run, working. */
async function working(fields: string[] = [], projectToml = ""): Promise<Run> {
  await open({ "DASH-1": fields }, { project: projectToml });
  const [result] = await dispatcher().pass();
  if (!result?.started) throw new Error(`didn't start: ${JSON.stringify(result)}`);
  return result.run;
}

describe("a ticket that asks for more waits (§7.1, §7.12)", () => {
  test("it doesn't start, with an elevation item that shows each set, who asked and why", async () => {
    await open({ "DASH-1": [...MAIL, "  - registries"], "DASH-2": [] });
    const results = await dispatcher().pass();
    expect(results.map((r) => r.run.ticket)).toEqual(["DASH-2"]);
    expect(items()).toEqual([["elevation", "DASH-1", "asks for mail and registries"]]);
    const [entry] = inboxEntries(inboxItems(store, NOW), store, NOW);
    expect(entry).toMatchObject({ id: "elevation:dash/DASH-1", rank: 85, title: "Ticket DASH-1" });
    expect(entry?.elevation).toMatchObject({
      refusal: null,
      marks: [],
      sets: [
        {
          set: "mail",
          by: "agent:r_old",
          reason: "Mail the notes",
          state: "needs_sign_off",
          description: "Send mail",
          network: ["mail.example.com"],
        },
        { set: "registries", by: "human", network: ["registry.npmjs.org"] },
      ],
    });
  });

  test("a pre-approved set needs no sign-off", async () => {
    const run = await working(["permissions: [mail]"], '[permissions]\napproved = ["mail"]\n');
    expect(run.permissions).toMatchObject({ sets: ["default", "mail"], pre_approved: ["mail"] });
    expect(run.permissions?.elevation).toBeUndefined();
    expect(items()).toEqual([]);
  });

  test("a ticket that wouldn't start anyway doesn't ask yet", async () => {
    await open({
      "DASH-1": ["permissions: [mail]", "status: todo"],
      "DASH-2": ["permissions: [mail]", "depends_on: [DASH-1]"],
      "DASH-3": ["permissions: [mail]", "agent: never"],
    });
    expect(items()).toEqual([]);
  });

  test("a ticket no node can take waits for that first (§7.3)", async () => {
    await open({ "DASH-1": ["permissions: [gpu]"] });
    await dispatcher().pass();
    expect(items().map(([kind]) => kind)).toEqual(["agent_stopped"]);
  });
});

describe("Approve grants the next run only", () => {
  test("the run starts with the set and records who approved it; the grant is gone", async () => {
    await open({ "DASH-1": MAIL });
    expect(await approve()).toEqual(["mail"]);
    expect(await grantsFile()).toMatchObject({ dash: { "DASH-1": { sets: ["mail"] } } });
    expect(items()).toEqual([]);
    expect(ticketDetail(store, project(), ticket()).permissions.requests[0]?.state).toBe(
      "approved",
    );
    const [result] = await dispatcher().pass();
    expect(errors).toEqual([]);
    expect(store.run(result?.run.id as string)?.permissions).toEqual({
      sets: ["default", "mail"],
      pre_approved: [],
      enforced: true,
      elevation: {
        sets: ["mail"],
        approved_at: NOW.toISOString(),
        how: "elevation",
        asked: [{ set: "mail", by: "agent:r_old", reason: "Mail the notes" }],
      },
    });
    expect(grant()).toBeUndefined();
    expect(await grantsFile()).toEqual({});
  });

  test("the grant survives a restart of the engine", async () => {
    await open({ "DASH-1": MAIL });
    await approve();
    await store.close();
    await load();
    const [result] = await dispatcher().pass();
    expect(result?.run.permissions?.elevation?.sets).toEqual(["mail"]);
  });

  test("a rework run asks again, and starts once approved again", async () => {
    await open({ "DASH-1": MAIL });
    await approve();
    const [first] = await dispatcher().pass();
    const id = first?.run.id as string;
    await store.updateRun(id, (r) => ({ ...r, submitted_at: now().toISOString() }));
    await store.addReview(
      "dash",
      "DASH-1",
      (round) => ({
        ticket: "DASH-1",
        round,
        run: "r_rev",
        profile: "reviewer",
        base: "main@3f2c1a0",
        head: "board/DASH-1@9e8d7b6",
        verdict: "reject",
        risk: "low",
        criteria: [],
        findings: [{ severity: "major", title: "Off by one" }],
        submitted: now().toISOString(),
      }),
      "agent:r_rev",
    );
    expect(await dispatcher().pass()).toEqual([]);
    expect(items()).toEqual([["elevation", "DASH-1", "asks for mail"]]);
    // Nothing was ended for it.
    expect(store.run(id)?.ended_at).toBeNull();
    await approve();
    const [second] = await dispatcher().pass();
    expect(second?.run.permissions?.elevation).toMatchObject({ sets: ["mail"], how: "elevation" });
    expect(second?.run.id).not.toBe(id);
  });

  test("part of the sets: the ticket waits for the rest, then starts with both", async () => {
    await open({ "DASH-1": ["permissions: [mail, registries]"] });
    expect(await approve(["mail"])).toEqual(["mail"]);
    expect(await dispatcher().pass()).toEqual([]);
    expect(items()).toEqual([["elevation", "DASH-1", "asks for registries"]]);
    expect(await approve()).toEqual(["mail", "registries"]);
    const [result] = await dispatcher().pass();
    expect(result?.run.permissions?.sets).toEqual(["default", "mail", "registries"]);
  });

  const setPermissions = (sets: string[]) =>
    store.updateTicket("dash", "DASH-1", (t) => ({ ...t, permissions: sets }), "human");

  test("a set asked for since cancels the whole grant; one removed keeps the rest", async () => {
    await open({ "DASH-1": ["permissions: [mail, registries]"] });
    await approve();
    await setPermissions(["mail"]);
    expect(grant()?.sets).toEqual(["mail"]);
    await setPermissions(["mail", "registries"]);
    expect(grant()).toBeUndefined();
    expect(items()).toEqual([["elevation", "DASH-1", "asks for mail and registries"]]);
  });

  test("a cancelled ticket's grant lapses", async () => {
    await open({ "DASH-1": MAIL });
    await approve();
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status: "cancelled" }), "human");
    expect(grant()).toBeUndefined();
  });

  test("a set the ticket doesn't ask for, or none to approve: not_requested", async () => {
    await open({ "DASH-1": [] });
    expect(await codeOf(approve())).toBe("not_requested");
    expect(await codeOf(approve(["mail"]))).toBe("not_requested");
    expect(await codeOf(refuse(["mail"]))).toBe("not_requested");
  });
});

describe("Refuse", () => {
  test("removes the sets from the ticket, which then starts without", async () => {
    await open({ "DASH-1": ["permissions: [mail, registries]"] });
    expect((await refuse(["mail"])).sets).toEqual(["mail"]);
    expect(ticket().permissions).toEqual(["registries"]);
    await refuse();
    expect(ticket().permissions).toBeUndefined();
    const [result] = await dispatcher().pass();
    expect(result?.run.permissions?.sets).toEqual(["default"]);
  });

  test("keeps the grant of the sets that stay", async () => {
    await open({ "DASH-1": ["permissions: [mail, registries]"] });
    await approve(["mail"]);
    await refuse();
    expect(grant()?.sets).toEqual(["mail"]);
    const [result] = await dispatcher().pass();
    expect(result?.run.permissions?.elevation?.sets).toEqual(["mail"]);
  });
});

describe("what can't be approved (§7.12)", () => {
  const bare = { ...GLOBAL, agents: { ...GLOBAL.agents, reviewer: { argv: ["claude"] } } };

  test("a project that runs unsandboxed: needs_sandbox, with its mark on the item", async () => {
    await open({ "DASH-1": MAIL }, { global: bare });
    expect(await codeOf(approve())).toBe("needs_sandbox");
    const [entry] = inboxEntries(inboxItems(store, NOW), store, NOW);
    expect(entry?.elevation?.refusal).toMatchObject({ code: "needs_sandbox", sets: ["mail"] });
    expect(entry?.elevation?.marks[0]).toStartWith("runs unsandboxed: reviewer");
  });

  test("git_push with an HTTPS repo: needs_ssh_remote", async () => {
    await open(
      { "DASH-1": ["permissions: [push, mail]"] },
      { repo: "https://example.com/example/dash.git" },
    );
    expect(await codeOf(approve())).toBe("needs_ssh_remote");
    expect(await approve(["mail"])).toEqual(["mail"]);
  });

  test("a grant lapses when the sandbox goes, and the item comes back", async () => {
    await open({ "DASH-1": MAIL });
    await approve();
    store.setGlobal(bare);
    expect(await dispatcher().pass()).toEqual([]);
    expect(grant()).toBeUndefined();
    expect(items()).toEqual([["elevation", "DASH-1", "asks for mail"]]);
    expect(store.runs()).toEqual([]);
  });
});

describe("an agent asks for more", () => {
  const request = (run: Run, sets: string[]) =>
    requestSets({ store, runtime, now }, store.run(run.id) as Run, sets, "Mail the notes");

  test("its run ends; approved, a new one continues in the same worktree with the note", async () => {
    const run = await working();
    const result = await request(run, ["mail"]);
    expect(result).toMatchObject({ granted: false, requested: ["mail"] });
    expect(store.run(run.id)).toMatchObject({
      state: "stopped",
      elevation_requested: { sets: ["mail"], reason: "Mail the notes" },
    });
    expect(runtime.callsOf("kill").length).toBe(1);
    expect(ticket().permissions).toEqual([
      { set: "mail", by: `agent:${run.id}`, reason: "Mail the notes" },
    ]);
    // The elevation item stands for the stopped run.
    expect(items()).toEqual([["elevation", "DASH-1", "asks for mail"]]);
    expect(await dispatcher().pass()).toEqual([]);

    await approve();
    const [next] = await dispatcher().pass();
    expect(errors).toEqual([]);
    expect(next?.run).toMatchObject({ kind: "implement", node: run.node, worktree: run.worktree });
    expect(next?.run.permissions?.elevation?.sets).toEqual(["mail"]);
    expect(items()).toEqual([]);
    const task = await taskOf(next as StartRunResult);
    expect(task).toContain("Continuing after a permission request");
    expect(task).toContain("This run has `mail`.");
  });

  test("refused, the stopped run is the person's: its agent_stopped item appears", async () => {
    const run = await working();
    await request(run, ["mail"]);
    await refuse();
    expect(items().map(([kind]) => kind)).toEqual(["agent_stopped"]);
    expect(await dispatcher().pass()).toEqual([]);
    const restarted = await dispatcher().restart(store.run(run.id) as Run);
    expect(restarted.run.permissions?.sets).toEqual(["default"]);
  });

  test("a pre-approved set it lacks: a new run has it without sign-off", async () => {
    const run = await working([], '[permissions]\napproved = ["mail"]\n');
    expect((await request(run, ["mail"])).granted).toBe(false);
    expect(items()).toEqual([]);
    const [next] = await dispatcher().pass();
    expect(next?.run.permissions).toMatchObject({ pre_approved: ["mail"] });
  });

  /** Passes once, moving DASH-1 to `status` at the first command of the start, and back. */
  async function passMoving(status: string): Promise<void> {
    const moveTo = (to: string) =>
      store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status: to }), "human");
    let moved = false;
    runtime.onExec(async (...call) => {
      if (!moved && store.runs().some((r) => r.state === "starting")) {
        moved = true;
        await moveTo(status);
      }
      return answers(...call);
    });
    const [result] = await dispatcher().pass();
    expect(moved).toBe(true);
    expect(result?.run).toMatchObject({ state: "cancelled", dropped: true });
    await moveTo("in_progress");
  }

  test("its follow-up dropped as the ticket moved: moved back, a new run continues it", async () => {
    const run = await working([], '[permissions]\napproved = ["mail"]\n');
    await request(run, ["mail"]);
    await passMoving("todo");
    expect(items()).toEqual([]);
    const [next] = await dispatcher().pass();
    expect(next?.run).toMatchObject({ state: "working", worktree: run.worktree });
    expect(next?.run.permissions).toMatchObject({ pre_approved: ["mail"] });
    expect(await taskOf(next as StartRunResult)).toContain("Continuing after a permission request");
    expect(await dispatcher().pass()).toEqual([]);
  });

  test("its approved follow-up dropped so: moved back, the person is asked again, then it goes on", async () => {
    const run = await working();
    await request(run, ["mail"]);
    await approve();
    await passMoving("todo");
    // The sign-off went with the dropped run (D144).
    expect(items()).toEqual([["elevation", "DASH-1", "asks for mail"]]);
    expect(await dispatcher().pass()).toEqual([]);
    await approve();
    const [next] = await dispatcher().pass();
    expect(next?.run).toMatchObject({ state: "working", worktree: run.worktree });
    expect(next?.run.permissions?.elevation?.sets).toEqual(["mail"]);
  });

  const setAgent = (agent: "never" | "auto") =>
    store.updateTicket("dash", "DASH-1", (t) => ({ ...t, agent }), "human");
  const moveTo = (status: string) =>
    store.updateTicket("dash", "DASH-1", (t) => ({ ...t, status }), "human");
  const actions = () => ({ store, runtime, now });
  /** How the person says that the stopped run's work shall not go on by itself. */
  const STOPS = {
    "a take over": (run: Run) => takeOver(actions(), store.run(run.id) as Run),
    "agent: never": () => setAgent("never"),
    "a cancel": (run: Run) => cancelRun(actions(), store.run(run.id) as Run),
  };

  /** DASH-1's first run, or the rework run after it, ended to ask for the pre-approved `mail`. */
  async function asking(kind: "first" | "rework"): Promise<Run> {
    let run = await working([], '[permissions]\napproved = ["mail"]\n');
    if (kind === "rework") {
      const at = now().toISOString();
      await store.updateRun(run.id, (r) => ({
        ...r,
        state: "submitted",
        submitted_at: at,
        ended_at: at,
      }));
      await store.addFixRequest(
        "dash",
        "DASH-1",
        (number) => ({
          ticket: "DASH-1",
          number,
          reason: "conflict",
          pr: "https://github.com/example/dash/pull/1",
          head: "board/DASH-1@9e8d7b6",
          base: "main@3f2c1a0",
          checks: [],
          at: now().toISOString(),
        }),
        "system",
      );
      const [rework] = await dispatcher().pass();
      run = rework?.run as Run;
      expect(run.state).toBe("working");
    }
    await request(run, ["mail"]);
    return run;
  }

  const TABLE = (["first", "rework"] as const).flatMap((kind) =>
    (Object.keys(STOPS) as (keyof typeof STOPS)[]).flatMap((by) =>
      (["before its start", "during it", "after it was dropped"] as const).map(
        (when) => [by, when, kind] as const,
      ),
    ),
  );

  test.each(TABLE)(
    "%s %s: the follow-up of a %s run doesn't start, also once the ticket is in progress",
    async (by, when, kind) => {
      const run = await asking(kind);
      if (when === "during it") {
        let acted = false;
        let refused: string | undefined;
        runtime.onExec(async (...call) => {
          if (!acted && store.runs().some((r) => r.state === "starting")) {
            acted = true;
            if (by === "a take over") refused = await codeOf(STOPS[by](run));
            else await STOPS[by](run);
          }
          return answers(...call);
        });
        const [result] = await dispatcher().pass();
        expect(acted).toBe(true);
        if (by === "a take over") {
          // Refused, as for any run still starting: the new run is the one to take over.
          expect(refused).toBe("not_latest");
          expect(result?.run.state).toBe("working");
          await STOPS[by](result?.run as Run);
        } else expect(result?.run).toMatchObject({ state: "cancelled", dropped: true });
      } else {
        if (when === "after it was dropped") await passMoving("todo");
        await STOPS[by](run);
      }
      await moveTo("in_progress");
      const before = store.runs().length;
      expect(await dispatcher().pass()).toEqual([]);
      expect(store.runs()).toHaveLength(before);
      if (by === "a take over" && when === "during it") return;
      expect(items().map(([kind]) => kind)).toEqual(by === "a cancel" ? [] : ["agent_stopped"]);

      // Once agents may take the ticket again, the work goes on.
      await setAgent("auto");
      const results = await dispatcher().pass();
      expect(results.map((r) => r.run.state)).toEqual(by === "a cancel" ? [] : ["working"]);
    },
  );

  test("sets it has are answered at once; the run goes on", async () => {
    const run = await working(["permissions: [mail]"], '[permissions]\napproved = ["mail"]\n');
    expect(await request(run, ["mail"])).toMatchObject({ granted: true, requested: [] });
    expect(store.run(run.id)?.ended_at).toBeNull();
  });

  test("an unknown set, a submitted run and an ended run are refused", async () => {
    const run = await working();
    expect(await codeOf(request(run, ["nope"]))).toBe("unknown_permission_set");
    await store.updateRun(run.id, (r) => ({ ...r, submitted_at: now().toISOString() }));
    expect(await codeOf(request(run, ["mail"]))).toBe("already_submitted");
    await store.updateRun(run.id, ({ submitted_at: _, ...r }) => ({
      ...r,
      state: "failed",
      ended_at: now().toISOString(),
    }));
    expect(await codeOf(request(run, ["mail"]))).toBe("run_over");
    expect(ticket().permissions).toBeUndefined();
  });
});

describe("the person's restart is a sign-off (§7.8, §7.12)", () => {
  async function elevated(): Promise<Run> {
    await open({ "DASH-1": ["permissions: [mail, registries]"] });
    await approve();
    const [result] = await dispatcher().pass();
    return store.run(result?.run.id as string) as Run;
  }
  const restart = (run: Run) => dispatcher().restart(store.run(run.id) as Run);
  const setPermissions = (sets: string[]) =>
    store.updateTicket("dash", "DASH-1", (t) => ({ ...t, permissions: sets }), "human");

  test("it grants the run's elevated sets again, those the ticket still asks for", async () => {
    const run = await elevated();
    await setPermissions(["mail"]);
    const { run: next } = await restart(run);
    expect(next.permissions).toMatchObject({
      sets: ["default", "mail"],
      elevation: { sets: ["mail"], how: "restart" },
    });
  });

  test("another set that needs sign-off: needs_sign_off, and the run goes on", async () => {
    const run = await elevated();
    await setPermissions(["mail", "registries", "push"]);
    expect(await codeOf(restart(run))).toBe("needs_sign_off");
    expect(store.run(run.id)?.ended_at).toBeNull();
    await approve(["push"]);
    const { run: next } = await restart(run);
    expect(next.permissions?.elevation?.sets).toEqual(["mail", "registries", "push"]);
    expect(grant()).toBeUndefined();
  });

  test("the sandbox gone: needs_sandbox, and nothing ends", async () => {
    const run = await elevated();
    store.setGlobal({ ...GLOBAL, agents: { ...GLOBAL.agents, reviewer: { argv: ["claude"] } } });
    expect(await codeOf(restart(run))).toBe("needs_sandbox");
    expect(store.run(run.id)?.ended_at).toBeNull();
    expect(runtime.callsOf("kill")).toEqual([]);
  });

  /** DASH-1's run without any elevation, over in `state`, and `mail` asked for since. */
  async function refusedRestart(state: "failed" | "stopped" | "working"): Promise<Run> {
    const run = await working();
    if (state !== "working") {
      await store.updateRun(run.id, (r) => ({ ...r, state, ended_at: now().toISOString() }));
    }
    await setPermissions(["mail"]);
    expect(await codeOf(restart(run))).toBe("needs_sign_off");
    return run;
  }
  const kinds = () => items().map(([kind]) => kind);

  test.each(["failed", "stopped", "working"] as const)(
    "refused for a %s run, the inbox asks; approved, the restart gets the set, once",
    async (state) => {
      const run = await refusedRestart(state);
      expect(kinds()).toEqual(state === "working" ? ["elevation"] : ["elevation", "agent_stopped"]);
      const entry = inboxEntries(inboxItems(store, NOW), store, NOW)[0];
      expect(entry?.id).toBe(`elevation:dash/${run.id}`);
      expect(entry?.elevation).toMatchObject({ refusal: null, sets: [{ set: "mail" }] });

      await approve();
      expect(kinds()).not.toContain("elevation");
      // Approving starts nothing: the run is still the person's to restart.
      expect(await dispatcher().pass()).toEqual([]);
      const { run: next } = await restart(run);
      expect(next.permissions?.elevation?.sets).toEqual(["mail"]);
      expect(grant()).toBeUndefined();
      expect(items()).toEqual([]);
      // A set asked for after that needs its own sign-off.
      await setPermissions(["mail", "registries"]);
      expect(await codeOf(restart(next))).toBe("needs_sign_off");
      expect(kinds()).toEqual(["elevation"]);
    },
  );

  test("refused in the inbox, the restart goes without the set", async () => {
    const run = await refusedRestart("failed");
    await refuse();
    expect(kinds()).toEqual(["agent_stopped"]);
    const { run: next } = await restart(run);
    expect(next.permissions?.sets).toEqual(["default"]);
  });

  test("the inbox asks only for the sets the run wasn't given; Refuse keeps the others", async () => {
    const run = await elevated();
    await setPermissions(["mail", "registries", "gpu"]);
    expect(await codeOf(restart(run))).toBe("needs_sign_off");
    expect(items()).toEqual([["elevation", "DASH-1", "asks for gpu"]]);
    expect(asked()).toEqual(["gpu"]);
    await refuse(asked());
    expect(items()).toEqual([]);
    const { run: next } = await restart(run);
    expect(next.permissions?.elevation?.sets).toEqual(["mail", "registries"]);
  });

  test("the inbox asks too for a ticket set to agent: never, which a restart ignores", async () => {
    const run = await refusedRestart("failed");
    await store.updateTicket("dash", "DASH-1", (t) => ({ ...t, agent: "never" }), "human");
    expect(await codeOf(restart(run))).toBe("needs_sign_off");
    expect(kinds()).toContain("elevation");
    await approve();
    expect((await restart(run)).run.permissions?.elevation?.sets).toEqual(["mail"]);
  });

  test("the inbox asks too when the run's node lacks what the set requires", async () => {
    const run = await working();
    await store.updateRun(run.id, (r) => ({
      ...r,
      state: "failed",
      ended_at: now().toISOString(),
    }));
    await setPermissions(["gpu"]);
    await dispatcher().pass();
    expect(await codeOf(restart(run))).toBe("needs_sign_off");
    expect(kinds()).toContain("elevation");
  });

  test("the inbox doesn't ask where no restart is offered: a cancelled run", async () => {
    const run = await working();
    await store.updateRun(run.id, (r) => ({
      ...r,
      state: "cancelled",
      ended_at: now().toISOString(),
    }));
    await setPermissions(["mail"]);
    expect(items()).toEqual([]);
  });

  /** Changes something while the restarted run's agent is being killed. */
  function whileKilled(change: () => unknown): void {
    const kill = runtime.kill.bind(runtime);
    runtime.kill = async (terminal) => {
      const killed = await kill(terminal);
      await change();
      return killed;
    };
  }

  test("a set asked for while the agent is killed: refused, and the run is the person's", async () => {
    const run = await working();
    whileKilled(() => setPermissions(["mail"]));
    expect(await codeOf(restart(run))).toBe("needs_sign_off");
    expect(store.runs().map((r) => [r.id, r.state])).toEqual([[run.id, "stopped"]]);
    expect(kinds()).toEqual(["elevation", "agent_stopped"]);
    await approve();
    const { run: next } = await restart(run);
    expect(next.permissions?.elevation?.sets).toEqual(["mail"]);
    expect(items()).toEqual([]);
  });

  test("the sandbox gone while the agent is killed: needs_sandbox, and the run is the person's", async () => {
    const run = await elevated();
    whileKilled(() =>
      store.setGlobal({ ...GLOBAL, agents: { ...GLOBAL.agents, reviewer: { argv: ["claude"] } } }),
    );
    expect(await codeOf(restart(run))).toBe("needs_sandbox");
    expect(store.runs().map((r) => r.state)).toEqual(["stopped"]);
    expect(kinds()).toEqual(["agent_stopped"]);
  });

  test("a set the config no longer defines: unknown_permission_set, never to approve", async () => {
    const run = await elevated();
    store.setGlobal({ ...GLOBAL, permissions: { registries: SETS?.registries ?? {} } });
    const error = await restart(run).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "unknown_permission_set",
      message:
        "DASH-1 can't start again now: the config defines no permission set mail; remove it from the ticket, or define it in the config",
      details: { sets: ["mail"] },
    });
    expect(store.run(run.id)?.ended_at).toBeNull();
    expect(runtime.callsOf("kill")).toEqual([]);
    expect(items()).toEqual([]);
    await setPermissions(["registries"]);
    expect((await restart(run)).run.permissions?.elevation?.sets).toEqual(["registries"]);
  });

  test("the inbox names the sets a restart grants again", async () => {
    const run = await elevated();
    await store.updateRun(run.id, (r) => ({
      ...r,
      state: "failed",
      ended_at: now().toISOString(),
    }));
    const [entry] = inboxEntries(inboxItems(store, NOW), store, NOW);
    expect(entry).toMatchObject({ kind: "agent_stopped", restart_sets: ["mail", "registries"] });
  });
});

describe("a hand-off after a usage limit keeps the grant (§7.11, §7.12)", () => {
  /** DASH-1's run with `mail` approved, stopped at a usage limit, its hand-off due. */
  async function limited(): Promise<Run> {
    await open({ "DASH-1": MAIL });
    await approve();
    const [result] = await dispatcher().pass();
    return store.updateRun(result?.run.id as string, (r) => ({
      ...r,
      state: "stopped",
      ended_at: now().toISOString(),
      limit: { account: "company", reason: "session", until: NOW.toISOString() },
    }));
  }
  const setPermissions = (sets: string[]) =>
    store.updateTicket("dash", "DASH-1", (t) => ({ ...t, permissions: sets }), "human");
  const unsandbox = () =>
    load({ ...GLOBAL, agents: { ...GLOBAL.agents, reviewer: { argv: ["x"] } } });

  test("the new run starts without the person, with the same approval", async () => {
    const run = await limited();
    expect(items()).toEqual([]);
    const [next] = await dispatcher().pass();
    expect(errors).toEqual([]);
    expect(next?.run.handed_off_from).toBe(run.id);
    expect(next?.run.permissions?.elevation).toEqual(run.permissions?.elevation as never);
  });

  test("a set the ticket no longer asks for isn't kept", async () => {
    await limited();
    await setPermissions([]);
    const [next] = await dispatcher().pass();
    expect(next?.run.permissions?.sets).toEqual(["default"]);
    expect(next?.run.permissions?.elevation).toBeUndefined();
  });

  test("one asked for since waits for the person, then goes on with both", async () => {
    const run = await limited();
    await setPermissions(["mail", "registries"]);
    expect(await dispatcher().pass()).toEqual([]);
    expect(items()).toEqual([["elevation", "DASH-1", "asks for registries"]]);
    expect(asked()).toEqual(["registries"]);
    await approve(asked());
    expect(items()).toEqual([]);
    const [next] = await dispatcher().pass();
    expect(next?.run.handed_off_from).toBe(run.id);
    expect(next?.run.permissions?.sets).toEqual(["default", "mail", "registries"]);
    expect(grant()).toBeUndefined();
  });

  test("one asked for since and refused: it goes on with the run's own", async () => {
    const run = await limited();
    await setPermissions(["mail", "registries"]);
    await refuse(asked());
    const [next] = await dispatcher().pass();
    expect(next?.run.handed_off_from).toBe(run.id);
    expect(next?.run.permissions?.elevation?.sets).toEqual(["mail"]);
  });

  test("the sandbox gone: it doesn't start, and the stopped run is the person's", async () => {
    const run = await limited();
    await store.close();
    await unsandbox();
    expect(await dispatcher().pass()).toEqual([]);
    expect(store.run(run.id)?.handoff_refused).toContain("needs sandboxed profiles");
    expect(items().map(([kind]) => kind)).toEqual(["elevation", "agent_stopped"]);
    const entries = inboxEntries(inboxItems(store, NOW), store, NOW);
    expect(entries.find((i) => i.kind === "agent_stopped")?.reason).toStartWith(
      "its hand-off can't start: needs sandboxed profiles",
    );
    expect(entries.find((i) => i.kind === "elevation")?.elevation?.refusal?.code).toBe(
      "needs_sandbox",
    );
    // Refused, it runs again only when the person restarts it.
    await refuse();
    expect(items().map(([kind]) => kind)).toEqual(["agent_stopped"]);
    expect(await dispatcher().pass()).toEqual([]);
    await store.close();
    await unsandbox();
    expect(items().map(([kind]) => kind)).toEqual(["agent_stopped"]);
  });
});
