// Copied by mods/build.ts from mods/shared/board-agent.js; do not edit.
// @ts-check
/**
 * Reaching a run's agent from the Herdr app (spec §7.10), and naming the
 * spaces and tabs run terminals appear in (§7.6). Plain functions over what
 * the app reports (`terminals()`, `agents()`, `panes()`, `spaces()`), so they
 * run under `bun test`; the mods pass the app's data in and run the commands
 * that come back. Copied into each mod's `lib/` by `mods/build.ts`.
 *
 * "Go to agent":
 * - When the app shows the run's terminal as one of its agents, it is
 *   focused natively (`agent.focus`).
 * - Otherwise a pane runs `board attach <KEY> --run <id>`, which reaches the
 *   terminal through the engine, and the person is told that `board nodes connect`
 *   shows the worker's agents in the app.
 *
 * The run's terminal is found by its `board.run` label first: the engine
 * records the address as the control node's herdr-core gives it (`t7`,
 * `gpu-box/t7`), and the app on another computer sees the same terminal
 * under its own machine names (`homelab/t7`). The address itself is the
 * fallback.
 */

/** @typedef {import("./contract.js").Run} Run */

/** The labels every run terminal carries (§7.6). */
export const RUN_LABEL = "board.run";
export const TICKET_LABEL = "board.ticket";
export const PROJECT_LABEL = "board.project";

/** What `board nodes connect` is for, said when "Go to agent" has to attach. */
export const CONNECT_HINT =
  "This app doesn't show the worker's agents: run `board nodes connect` to reach them natively.";

/** Said of a planning or chat run the app doesn't show: `board attach` takes a ticket's key, and it has none. */
export const NOT_SHOWN_WITHOUT_TICKET =
  "This app doesn't show the run's terminal: run `board nodes connect` to reach the workers' agents here, or open it in the web board.";

/**
 * A terminal as `terminals()` reports it: its address and labels.
 *
 * @typedef {{ address: string; labels?: Record<string, string> | null }} TerminalLike
 */

/**
 * An agent as `agents()` reports it.
 *
 * @typedef {{ address: string; space?: string; tab?: string }} AgentLike
 */

/**
 * What the app reports, for {@link goToAgent}.
 *
 * @typedef {object} AppView
 * @property {readonly TerminalLike[]} terminals
 * @property {readonly AgentLike[]} agents
 */

/**
 * The app's address of the run's terminal when the app shows it as an
 * agent, else null.
 *
 * @param {Pick<Run, "id" | "terminal">} run
 * @param {AppView} app
 * @returns {string | null}
 */
export function nativeAddress(run, app) {
  const labelled = app.terminals.find((t) => t.labels?.[RUN_LABEL] === run.id)?.address;
  const agents = new Set(app.agents.map((a) => a.address));
  for (const address of [labelled, run.terminal]) {
    if (typeof address === "string" && agents.has(address)) return address;
  }
  return null;
}

/** @param {Pick<Run, "state">} run */
export function isRunInProgress(run) {
  return run.state === "starting" || run.state === "working" || run.state === "blocked";
}

/**
 * Whether the engine can attach to the run's agent: it has a terminal, and
 * is under way or rests there after only the stop grace ended the run
 * (`rested`, §7.8). The same rule as `agentReachable` in
 * `packages/core/run-actions`, which not every mod has; a test compares them.
 *
 * @param {Pick<Run, "state" | "terminal" | "rested">} run
 */
export function agentReachable(run) {
  if (run.terminal === null) return false;
  return isRunInProgress(run) || (run.state === "stopped" && run.rested === true);
}

/**
 * An app command: `run(name, args)`.
 *
 * @typedef {{ name: string; args: Record<string, unknown> }} AppCommand
 */

/**
 * What "Go to agent" does for a run (§7.10):
 * - `native`: the app shows the terminal; `command` focuses it.
 * - `attach`: a pane running `board attach <KEY> --run <id>`; `hint` suggests
 *   `board nodes connect`.
 * - `none`: nothing can reach it; `reason` says why.
 *
 * @typedef {{ kind: "native"; address: string; command: AppCommand }
 *   | { kind: "attach"; command: AppCommand; hint: string }
 *   | { kind: "none"; reason: string }} AgentRoute
 */

/**
 * @param {Pick<Run, "id" | "ticket" | "terminal" | "state" | "rested">} run
 * @param {AppView} app
 * @returns {AgentRoute}
 */
export function goToAgent(run, app) {
  const address = nativeAddress(run, app);
  if (address !== null) {
    return {
      kind: "native",
      address,
      command: { name: "agent.focus", args: { terminal: address } },
    };
  }
  if (run.terminal === null) return { kind: "none", reason: "The run is still starting." };
  if (!agentReachable(run)) {
    return {
      kind: "none",
      reason: `The run has ${run.state}, and this app doesn't show its terminal.`,
    };
  }
  if (run.ticket === null) {
    return { kind: "none", reason: NOT_SHOWN_WITHOUT_TICKET };
  }
  return {
    kind: "attach",
    command: attachCommand(run.ticket, run.id),
    hint: CONNECT_HINT,
  };
}

/**
 * A pane, beside the focused one, running `board attach <KEY>` on the run:
 * the key alone stands for a run `board attach` picks, maybe another one.
 *
 * @param {string} ticket
 * @param {string} run
 * @returns {AppCommand}
 */
export function attachCommand(ticket, run) {
  const argv = ["board", "attach", ticket, "--run", run];
  return { name: "terminal.open", args: { argv, place: "right" } };
}

/**
 * Peeking at the run's terminal over the tab, when the app shows it; else null.
 *
 * @param {Pick<Run, "id" | "terminal">} run
 * @param {AppView} app
 * @returns {AppCommand | null}
 */
export function peekCommand(run, app) {
  const address = nativeAddress(run, app);
  return address === null ? null : { name: "terminal.peek", args: { terminal: address } };
}

/**
 * A ticket's runs (`GET /v1/tickets/:key/runs`).
 *
 * @param {string} key
 */
export function runsPath(key) {
  return `/v1/tickets/${encodeURIComponent(key)}/runs`;
}

/**
 * The run with id `id` among a ticket's runs (`{ runs }`), else undefined.
 *
 * @param {unknown} answer
 * @param {string} id
 * @returns {Run | undefined}
 */
export function findRun(answer, id) {
  const runs = /** @type {{ runs?: unknown } | null} */ (answer)?.runs;
  return Array.isArray(runs) ? runs.find((r) => r?.id === id) : undefined;
}

// ── Naming spaces and tabs (§7.6) ────────────────────────────────────────────

/**
 * @typedef {{ pane?: string; terminal: string | null; tab: string }} PaneLike
 * @typedef {{ id: string; name: string; named: boolean }} TabLike
 * @typedef {{ id: string; name: string; named: boolean; tabs: readonly TabLike[] }} SpaceLike
 */

/**
 * The renames that name run terminals' spaces after their project and their
 * tabs after their ticket (§7.6): the app names a space a `herdr.space`
 * label made after the folder and its tab by number, and the engine can't
 * rename them, as it may run on another node. Only spaces and tabs nobody
 * named are renamed, so a name the person gave stays; once renamed, they
 * count as named and aren't renamed again. A tab with run terminals of
 * different tickets is left alone, and so is a space with several projects'.
 *
 * @param {object} app
 * @param {readonly TerminalLike[]} app.terminals
 * @param {readonly PaneLike[]} app.panes
 * @param {readonly SpaceLike[]} app.spaces
 * @param {ReadonlyMap<string, string>} projectNames Project names by slug; a slug without one names its space.
 * @returns {AppCommand[]}
 */
export function spaceRenames(app, projectNames) {
  /** @type {Map<string, { project: string; ticket: string }>} */
  const byAddress = new Map();
  for (const t of app.terminals) {
    const project = t.labels?.[PROJECT_LABEL];
    if (typeof project !== "string" || project === "" || !t.labels?.[RUN_LABEL]) continue;
    byAddress.set(t.address, { project, ticket: t.labels?.[TICKET_LABEL] ?? "" });
  }
  if (byAddress.size === 0) return [];

  /** @type {Map<string, Set<string>>} Tickets by tab id. */
  const tabTickets = new Map();
  /** @type {Map<string, Set<string>>} Projects by tab id. */
  const tabProjects = new Map();
  for (const pane of app.panes) {
    const run = pane.terminal === null ? undefined : byAddress.get(pane.terminal);
    if (run === undefined) continue;
    add(tabTickets, pane.tab, run.ticket);
    add(tabProjects, pane.tab, run.project);
  }

  /** @type {AppCommand[]} */
  const commands = [];
  for (const space of app.spaces) {
    /** @type {Set<string>} */
    const projects = new Set();
    for (const tab of space.tabs) {
      for (const project of tabProjects.get(tab.id) ?? []) projects.add(project);
      const tickets = tabTickets.get(tab.id);
      if (tab.named || tickets === undefined || tickets.size !== 1) continue;
      const [ticket] = tickets;
      if (ticket && ticket !== tab.name) {
        commands.push({ name: "tab.rename", args: { id: tab.id, name: ticket } });
      }
    }
    if (space.named || projects.size !== 1) continue;
    const [project] = projects;
    const name = projectNames.get(/** @type {string} */ (project)) ?? project;
    if (name && name !== space.name) {
      commands.push({ name: "space.rename", args: { id: space.id, name } });
    }
  }
  return commands;
}

/**
 * Project names by slug from `GET /v1/projects` (`{ projects: [{ slug, name }] }`).
 *
 * @param {unknown} answer
 * @returns {Map<string, string>}
 */
export function projectNames(answer) {
  const projects = /** @type {{ projects?: unknown } | null | undefined} */ (answer)?.projects;
  /** @type {Map<string, string>} */
  const names = new Map();
  if (!Array.isArray(projects)) return names;
  for (const p of projects) {
    if (typeof p?.slug === "string" && typeof p?.name === "string") names.set(p.slug, p.name);
  }
  return names;
}

/**
 * Follows {@link spaceRenames} for a view: `next` gives the renames still to
 * make, each once per view, so a render that comes before the app has
 * applied a rename doesn't send it again.
 */
export class SpaceNamer {
  constructor() {
    /** @type {Set<string>} */
    this.sent = new Set();
  }

  /**
   * @param {Parameters<typeof spaceRenames>[0]} app
   * @param {ReadonlyMap<string, string>} names
   * @returns {AppCommand[]}
   */
  next(app, names) {
    const fresh = [];
    for (const command of spaceRenames(app, names)) {
      const key = `${command.name}:${command.args.id}=${command.args.name}`;
      if (this.sent.has(key)) continue;
      this.sent.add(key);
      fresh.push(command);
    }
    return fresh;
  }
}

/**
 * @param {Map<string, Set<string>>} map
 * @param {string} key
 * @param {string} value
 */
function add(map, key, value) {
  const set = map.get(key);
  if (set) set.add(value);
  else map.set(key, new Set([value]));
}
