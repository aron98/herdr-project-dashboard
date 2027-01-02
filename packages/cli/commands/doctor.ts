/**
 * `board doctor` (§4.3, §4.7, §7.9, §13.4): checks the whole setup from this
 * machine and says what to fix, one line each: this machine's way to the
 * engine (its `client.toml`, token and tunnels), the engine's version and
 * clock, the web board's outside address (`web_url`, §13.2) when it has one, and every node, which the engine checks now (`POST
 * /v1/nodes/check`): its reachability and readiness (§4.3), what the
 * workers' agents lack (`board nodes check`, run there by the engine), their
 * clocks, and what omac runs need on each worker a `sandbox = "omac"`
 * profile can run on (omac-herdr 0.5.0 or newer, `board-bridge`), and the
 * board's GitHub App, which the engine checks now too (`POST
 * /v1/forges/check`, §8.6): its key, and its installation and permissions
 * on each project's GitHub repository. It changes nothing. Exits with 1
 * when something stands in the way of runs: among them a node that is
 * unreachable or not ready.
 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  CONFIG_DEFAULTS,
  type GlobalConfig,
  type Health,
  healthContract,
  type RestartPending,
} from "@herdr-board/core";
import { agentsText } from "@herdr-board/core/view-actions";

import {
  canTakeRuns,
  ENGINE_ID_HEADER,
  ENGINE_VERSION,
  type ForgesCheckResponse,
  type NodesResponse,
} from "@herdr-board/engine";
import { parseArgs, positionals } from "../args.ts";
import { EngineClient, engineToken, engineUrl } from "../client.ts";
import type { CliContext } from "../context.ts";
import { healthSkew, skewMessage } from "../contract.ts";
import { type Forward, parseTunnelService } from "../setup/files.ts";
import { LocalHost } from "../setup/hosts.ts";
import { servableBind, servablePort } from "../setup/serve.ts";
import {
  ageOf,
  describeState,
  handMadeTunnels,
  healthOf,
  isOurs,
  isRunning,
  logCommand,
  parseServiceScan,
  REPLACED_DIR,
  removeCommand,
  restartCommand,
  type ServiceFile,
  scanServicesScript,
} from "../setup/services.ts";
import { engineRunsHere } from "./engine.ts";
import { clientNode } from "./engine-install.ts";
import { spawnExec } from "./nodes.ts";

export const DOCTOR_USAGE = `Usage: board doctor

Checks the setup from this machine and says what to fix, one line each
(spec §4.7): the way to the engine (client.toml, the token, this machine's
SSH tunnels), the engine's version and clock, whether the web board's
outside address (web_url, as board setup --tailscale-serve sets it) answers
and leads to this engine, and every node: whether the
control node reaches it, and whether it is ready for runs (board, git's
identity, the agents, their login and trust of worktree_root, the clock,
and on each worker a sandbox = "omac" profile can run on, omac-herdr 0.5.0
or newer and the board-bridge omac skill), and the board's GitHub App: its
private key, and that it is installed with the permissions it needs on each
project's GitHub repository. The engine checks every node and the App now
for it. It changes nothing; it exits with 1 when something holds runs
back, among them a node that is unreachable or not ready.`;

/** How far this machine's clock may be off the engine's, in s. */
const CLOCK_SKEW_S = 60;

export type Level = "ok" | "warning" | "problem";

export interface Check {
  level: Level;
  message: string;
}

const MARK: Record<Level, string> = { ok: "✓", warning: "!", problem: "✗" };

export async function doctorCommand(argv: readonly string[], context: CliContext): Promise<number> {
  positionals(parseArgs(argv, {}), [], DOCTOR_USAGE);
  const checks: Check[] = [];
  const add = (level: Level, message: string) => {
    checks.push({ level, message });
    if (!context.json) context.out(`${MARK[level]} ${message}`);
  };
  const found = await doctor(context, add);
  const nodes = found?.nodes;
  if (context.json) {
    // The checks, and the engine's answer about the nodes when it gave one.
    context.out(JSON.stringify(nodes ? { checks, ...nodes } : { checks }));
  } else if (nodes) {
    // The nodes with problems, the App's problems when the engine checked
    // it, and the warnings of both.
    const forges = found?.forges ?? [];
    const failing = nodes.nodes.filter((n) => !canTakeRuns(n)).length;
    const warned =
      nodes.nodes.reduce((sum, n) => sum + n.warnings.length, 0) +
      forges.filter((c) => c.level === "warning").length;
    const app = found?.forges
      ? `, ${forges.filter((c) => c.level === "problem").length} problem(s) with the GitHub App`
      : "";
    context.out(`${failing} node(s) with problems${app}, ${warned} warning(s).`);
  }
  return checks.some((c) => c.level === "problem") ? 1 : 0;
}

/**
 * Runs the checks; the engine's fresh check of the nodes, when it got that
 * far, and of the board's GitHub App, when the engine has that check.
 */
async function doctor(
  context: CliContext,
  add: (level: Level, message: string) => void,
): Promise<{ nodes: NodesResponse; forges?: ForgesCheckResponse["checks"] } | undefined> {
  // 1. This machine's way to the engine.
  const url = await engineUrl(context);
  const clientText = await readOptional(join(context.configDir, "client.toml"));
  const remote = clientText === undefined ? undefined : clientNode(clientText);
  const host = new URL(url).hostname;
  if (host === "localhost") {
    add(
      "warning",
      `the engine's URL ${url} names localhost; an SSH tunnel's key allows only 127.0.0.1 (its permitopen), so use http://127.0.0.1:${new URL(url).port || "80"} in ${join(context.configDir, "client.toml")}`,
    );
  }
  await checkTunnels(context, url, add);

  let token: string;
  try {
    token = await engineToken(context);
  } catch (error) {
    add("problem", (error as Error).message);
    return undefined;
  }

  // 2. The engine.
  const fetcher = context.fetch ?? fetch;
  let response: Response;
  try {
    response = await fetcher(`${url}/v1/health`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    const loopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
    const hint = remote
      ? loopback
        ? `the engine runs on ${remote}: is this machine's tunnel to it up (see above), and does the engine run there (ssh ${remote} .local/bin/board-engine-start)?`
        : `the engine runs on ${remote}: does it run there (ssh ${remote} .local/bin/board-engine-start), and does this machine reach that address?`
      : "start it with: board engine start (or board setup)";
    add("problem", `the engine doesn't answer at ${url} (${why}); ${hint}`);
    return undefined;
  }
  if (response.status === 401) {
    add(
      "problem",
      `the engine at ${url} refuses this machine's token; copy the current one from the engine's machine (~/.config/herdr-board/token there)`,
    );
    return undefined;
  }
  if (!response.ok) {
    add("problem", `the engine at ${url} answered ${response.status} to /v1/health`);
    return undefined;
  }
  const health = (await response.json()) as Health;
  add("ok", `the engine ${health.version} answers at ${url}${remote ? ` (on ${remote})` : ""}`);
  const skew = healthSkew(health);
  if (skew !== undefined) {
    const engine = { ...healthContract(health), version: health.version };
    add("problem", skewMessage(skew, engine, url).replace("\n", " "));
  } else if (health.version !== ENGINE_VERSION) {
    add(
      "warning",
      `this board is version ${ENGINE_VERSION}, the engine ${health.version}; install the same version on both`,
    );
  }
  for (const file of health.problems.invalid_files) {
    add("warning", `${file.path}: ${file.message}`);
  }
  for (const { part, message } of health.problems.stopped_parts ?? []) {
    add("problem", `the engine's ${part} didn't start (it keeps trying): ${message}`);
  }
  const date = Date.parse(response.headers.get("date") ?? "");
  if (Number.isFinite(date)) {
    const skew = Math.round((date - Date.now()) / 1000);
    if (Math.abs(skew) > CLOCK_SKEW_S) {
      add(
        "warning",
        `this machine's clock is ${Math.abs(skew)} s ${skew > 0 ? "behind" : "ahead of"} the engine's; turn on time sync on both (timedatectl set-ntp true, or Date & Time settings on macOS)`,
      );
    }
  }

  // Without a node's name in client.toml it may still be a tunnel's end.
  const here = remote === undefined && (await engineRunsHere(context).catch(() => false));
  await checkWebUrl(url, token, here ? "here" : remote, fetcher, add);

  // 3. The nodes, which the engine checks now, readiness included (D111):
  // not as its last periodic check found them.
  const client = new EngineClient(url, token, fetcher);
  let nodes: NodesResponse;
  try {
    nodes = await client.post<NodesResponse>("/v1/nodes/check");
  } catch (error) {
    add("problem", `can't check the nodes: ${(error as Error).message}`);
    return undefined;
  }
  for (const node of nodes.nodes) {
    const roles = node.roles.join(", ");
    if (!node.reachable) {
      add(
        "problem",
        `${node.node} (${roles}): unreachable: ${node.message ?? `not reachable (${node.state})`}`,
      );
      continue;
    }
    const named = (text: string) =>
      `${node.node}: ${text.startsWith(`on ${node.node}: `) ? text.slice(`on ${node.node}: `.length) : text}`;
    for (const problem of node.problems) add("problem", named(problem));
    for (const warning of node.warnings) add("warning", named(warning));
    if (node.ready === false && node.problems.length === 0) {
      add("problem", `${node.node} (${roles}): not ready for runs`);
    }
    const agents = agentsText(node);
    if (node.ready === false || node.problems.length > 0) continue;
    if (node.ready === null && node.roles.includes("worker")) {
      add(
        "warning",
        `${node.node} (${roles}): reachable, not checked for runs yet; run board doctor again`,
      );
    } else {
      add(
        "ok",
        `${node.node} (${roles}): ${node.roles.includes("worker") ? `ready for runs${agents === null ? "" : `, ${agents}`}` : "reachable"}`,
      );
    }
  }

  // 4. The board's GitHub App (§8.6), which the engine checks now: the key
  // and tokens never leave it.
  let forges: ForgesCheckResponse["checks"] | undefined;
  try {
    const response = await fetcher(`${url}/v1/forges/check`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(60_000),
    });
    // An engine from before the App (M6.10) has no such route.
    if (response.status !== 404) {
      if (!response.ok) throw new Error(`the engine answered ${response.status}`);
      forges = ((await response.json()) as ForgesCheckResponse).checks;
      for (const check of forges) add(check.level, check.message);
    }
  } catch (error) {
    const message = `can't check the board's GitHub App: ${(error as Error).message}`;
    forges = [{ level: "warning", message }];
    add("warning", message);
  }
  return forges === undefined ? { nodes } : { nodes, forges };
}

/** What an address answers to a sign-in without a token: which engine it is, and whether it would take one. */
async function signInProbe(
  url: string,
  fetcher: typeof fetch,
): Promise<{ status: number; engine: string | null }> {
  const response = await fetcher(`${url}/v1/session`, {
    method: "POST",
    headers: { origin: new URL(url).origin, "content-type": "application/json" },
    // No token: the address may lead to something that isn't the engine.
    body: "{}",
    redirect: "manual",
    // The first request to tailscale serve waits for its certificate.
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, engine: response.headers.get(ENGINE_ID_HEADER) };
}

/**
 * The web board's outside address (`web_url`, §13.2), when the engine has
 * one: it answers, leads to this engine and not another, and the engine takes
 * sign-ins from it. `where` is the engine's machine: `here`, its SSH host, or
 * `undefined` for another one whose name isn't known.
 */
async function checkWebUrl(
  url: string,
  token: string,
  where: string | undefined,
  fetcher: typeof fetch,
  add: (level: Level, message: string) => void,
): Promise<void> {
  let webUrl: string;
  let pending: boolean;
  /** Where the engine listens after its next start, and now when that differs. */
  let bind: string;
  let bindNow: RestartPending | undefined;
  let engine: Awaited<ReturnType<typeof signInProbe>>;
  try {
    const response = await fetcher(`${url}/v1/settings`, {
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) return;
    const view = (await response.json()) as {
      settings: GlobalConfig;
      restart_pending: RestartPending[];
    };
    if (view.settings.web_url === undefined) return;
    webUrl = new URL(view.settings.web_url).origin;
    pending = view.restart_pending.some((p) => p.setting === "web_url");
    bind = view.settings.bind ?? CONFIG_DEFAULTS.bind;
    bindNow = view.restart_pending.find((p) => p.setting === "bind");
    engine = await signInProbe(url, fetcher);
  } catch (error) {
    add("warning", `can't check the web board's address (web_url): ${(error as Error).message}`);
    return;
  }
  const here = where === "here";
  const machine = here ? "this machine" : (where ?? "the engine's machine");
  const again = `board setup --engine ${where ?? "<its SSH host>"} --tailscale-serve`;
  // What setup would refuse is said here already.
  const look =
    servablePort(bind) === undefined
      ? `the engine's bind is ${bind}, and tailscale serve reaches it on 127.0.0.1 only: set bind = "${servableBind(bind)}" in config.toml on ${machine}, restart the engine, then: ${again}`
      : bindNow
        ? `the engine still runs without bind = ${JSON.stringify(bind)}: restart it, then: ${again}`
        : `see tailscale serve status on ${machine}, and set it up again: ${again}`;
  let there: typeof engine;
  try {
    there = await signInProbe(webUrl, fetcher);
  } catch (error) {
    // From another machine, it may be this one that is off the tailnet.
    add(
      here ? "problem" : "warning",
      `the web board's address ${webUrl} (web_url) doesn't answer (${(error as Error).message}); ${here ? "" : "is this machine on the tailnet? If it is, "}${look}`,
    );
    return;
  }
  if (there.engine === null || there.engine !== engine.engine) {
    const what =
      there.engine !== null
        ? "leads to another engine"
        : there.status === 502
          ? "answers, but reaches no engine (502)"
          : `leads to something that isn't this engine (it answered ${there.status})`;
    add("problem", `the web board's address ${webUrl} (web_url) ${what}; ${look}`);
  } else if (pending) {
    add(
      "problem",
      `the engine doesn't use web_url = ${webUrl} yet, so signing in there is refused; restart it, or run: ${again}`,
    );
  } else if (there.status === 403) {
    add(
      "problem",
      `the web board's address ${webUrl} (web_url) leads to this engine, but signing in there is refused: the proxy in front of it must pass the browser's Host header on, as tailscale serve does`,
    );
  } else {
    add("ok", `the web board answers at ${webUrl}`);
  }
}

/**
 * This machine's tunnel services: the ones guided setup wrote, each up, just
 * started (it may still be connecting), not running or failing (ended with
 * an error and restarted every 10 s, or given up on), and ones made by hand
 * (`autossh`, say) that forward the board's own ports. The board's ports are
 * its tunnel services' forwards and the engine's URL here when it is on this
 * machine (a tunnel's end); hand-made tunnels on other ports aren't the
 * board's business.
 */
async function checkTunnels(
  context: CliContext,
  url: string,
  add: (level: Level, message: string) => void,
): Promise<void> {
  const os = (context.platform ?? process.platform) === "darwin" ? "Darwin" : "Linux";
  const result = await new LocalHost(context.exec ?? spawnExec).run(scanServicesScript(os));
  if (result.code !== 0) {
    const why = result.stderr.trim().split("\n").at(-1) || `exit ${result.code}`;
    add("warning", `couldn't look at the tunnel services here (${why})`);
    return;
  }
  const files = parseServiceScan(result.stdout);
  const boards = files.filter(isOurs);
  for (const file of boards) {
    const health = healthOf(file, os);
    const state = describeState(file, os);
    const restart = restartCommand(file, os);
    if (health === "up") {
      add("ok", `tunnel ${file.name} is up`);
    } else if (health === "starting") {
      // A tunnel's ssh runs while it connects, so a running one that started
      // just now isn't known to be up: it may be one more failing try.
      add(
        "warning",
        `tunnel ${file.name} started ${ageOf(file)} s ago (${state}): it may still be connecting, or keep failing and be started again every 10 s; run board doctor again in a minute; see why: ${logCommand(file, os)}`,
      );
    } else if (health === "failing") {
      add(
        "problem",
        `tunnel ${file.name} keeps failing (${state}); see why: ${logCommand(file, os)}; restart it: ${restart}`,
      );
    } else {
      add(
        "problem",
        `tunnel ${file.name} isn't running (${state}); see why: ${logCommand(file, os)}; start it: ${restart}`,
      );
    }
  }
  // The ports each of the board's tunnel services forwards, as `-L <port>`
  // and `-R <port>`, like a hand-made one's clashes.
  const portsOf = (file: ServiceFile) => {
    const forwards = parseTunnelService(file.text);
    const port = (f: Forward) => f.listen.split(":").at(-1);
    return [
      ...(forwards?.local ?? []).map((f) => `-L ${port(f)}`),
      ...(forwards?.remote ?? []).map((f) => `-R ${port(f)}`),
    ];
  };
  const ours: { local: Forward[]; remote: Forward[] } = { local: [], remote: [] };
  for (const file of boards) {
    const forwards = parseTunnelService(file.text);
    ours.local.push(...(forwards?.local ?? []));
    ours.remote.push(...(forwards?.remote ?? []));
  }
  const engine = new URL(url);
  if (["127.0.0.1", "localhost"].includes(engine.hostname) && engine.port) {
    ours.local.push({ listen: `127.0.0.1:${engine.port}`, to: "" });
  }
  const clashing = handMadeTunnels(files, ours).filter((h) => h.clashes.length > 0);
  for (const { file, tunnel, clashes } of clashing) {
    const health = healthOf(file, os);
    const state = describeState(file, os);
    const what = `~/${file.path} is a tunnel service the board didn't write (${file.name}, ${tunnel.program}, ${state}) on the board's ports (${clashes.join(", ")})`;
    const remove = `remove it (this stops it and moves its file to ~/${REPLACED_DIR}/): ${removeCommand(file, os)}`;
    // The board's own tunnel services that forward these ports: then the
    // hand-made one is in the way, or a leftover, never one to restart.
    const board = boards.filter((b) => portsOf(b).some((p) => clashes.includes(p)));
    if (board.length > 0) {
      const names = board.map((b) => b.name).join(", ");
      if (isRunning(health)) {
        add(
          "warning",
          `${what}, which the board's tunnel ${names} forwards too: while both run, one of them can't listen; ${remove}; or let board setup (board nodes add for a worker) replace it`,
        );
      } else {
        add(
          "warning",
          `${what}: a leftover file, not needed, as the board's tunnel ${names} forwards these ports now; don't start it again (it would take the port from the board's), ${remove}`,
        );
      }
    } else if (isRunning(health)) {
      add(
        "warning",
        `${what}${
          tunnel.program === "autossh"
            ? "; autossh waits longer and longer between tries after a failure, so after sleep or a network outage it can stay down for long"
            : ""
        }; if it is stuck, restart it: ${restartCommand(file, os)}; ${REPLACE}`,
      );
    } else if (health === "failing") {
      add(
        "problem",
        `${what}, keeps failing; see why: ${logCommand(file, os)}; restart it: ${restartCommand(file, os)}; ${REPLACE}`,
      );
    } else {
      // Stopped by hand, or never loaded: most likely a leftover, unless it
      // is how this machine reaches the engine (the checks below say).
      add(
        "warning",
        `${what}, isn't running; if the engine doesn't answer below and this is how this machine reaches it, start it: ${restartCommand(file, os)}, or let ${REPLACE_BY}; otherwise it is a leftover file: ${remove}`,
      );
    }
  }
}

const REPLACE_BY = "board setup (or board nodes add for a worker) replace it";
const REPLACE =
  "board setup (or board nodes add for a worker) replaces it with a tunnel service that comes back by itself 10 s after it ends";

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}
