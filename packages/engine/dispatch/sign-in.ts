/**
 * Agents that are signed out on a node (§7.8): {@link checkSignIn} notes on a
 * run that its agent stands at its sign-in screen, and {@link signedOut}
 * says whether a login is known not to work on a node, by the node check
 * (§4.7) or by such a run, so no new run starts there with it.
 */
import {
  accountPool,
  deriveInbox,
  isRunInProgress,
  LIMIT_READ_LINES,
  type Project,
  profileHarness,
  type ResolvedProfile,
  type Run,
  type RunSignIn,
  resolveProfile,
  showsSignIn,
  signInReason,
  signInSubject,
} from "@herdr-board/core";
import type { NodesResponse, NodeView } from "../nodes/service.ts";
import type { Topology } from "../nodes/topology.ts";
import type { NodeRuntime, TerminalAddress } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { inboxInput } from "../views/inbox.ts";
import { type RouteRunRequest, routeRun } from "./accounts.ts";

/** One login of an agent on a node: the node's own, an account's (§7.11) or a sandbox's (§7.9). */
export type AgentLogin = Omit<RunSignIn, "at">;

/**
 * The reasons of the notices about a signed-out agent start so (§7.3):
 * `agent signed out: claude on gpu-box`.
 */
export const SIGNED_OUT_PREFIX = "agent signed out: ";

/** Whether a notice's reason says that the ticket's agent is signed out on its node. */
export function isSignedOutReason(reason: string | undefined): boolean {
  return reason?.startsWith(SIGNED_OUT_PREFIX) === true;
}

/** The login a profile's run uses, with the account it is routed to, if any. */
function agentLogin(
  store: Store,
  profile: Pick<ResolvedProfile, "argv" | "sandbox">,
  accountName: string | undefined,
): AgentLogin | undefined {
  const pool = store.global ? accountPool(store.global) : undefined;
  const account = pool?.accounts.find((a) => a.name === accountName)?.account;
  const agent = account?.harness ?? profileHarness(profile);
  if (agent === undefined) return undefined;
  const own = accountName !== undefined && Object.keys(account?.env ?? {}).length > 0;
  return {
    agent,
    ...(own ? { account: accountName } : {}),
    ...(profile.sandbox === "omac" ? { sandbox: "omac" as const } : {}),
  };
}

const sameLogin = (a: AgentLogin, b: AgentLogin): boolean =>
  a.agent === b.agent && a.account === b.account && a.sandbox === b.sandbox;

/** What the run's screen said: at the sign-in screen, not there, or it couldn't be read. */
export type SignInSeen = boolean | undefined;

/**
 * Reads the terminal of a run whose agent rests, is blocked or ended, and
 * notes on the run whether it stands at its sign-in screen (§7.8). Nothing
 * of the screen is kept.
 */
export async function checkSignIn(
  options: {
    store: Store;
    runtime: NodeRuntime;
    now: () => Date;
    onError?: (error: unknown) => void;
  },
  run: Run,
  address: TerminalAddress,
): Promise<SignInSeen> {
  const { store, runtime, now } = options;
  const profile = resolveProfile(run.profile, store.global, store.project(run.project));
  const login = profile && agentLogin(store, profile, run.account);
  if (login === undefined) return undefined;
  let text: string;
  try {
    text = (await runtime.read(address, LIMIT_READ_LINES)).text;
  } catch (error) {
    options.onError?.(error);
    return undefined;
  }
  const seen = showsSignIn(login.agent, text);
  if (!seen) {
    await clearSignIn(store, run.id);
  } else {
    await store.updateRun(run.id, (current) =>
      current.sign_in !== undefined || !isRunInProgress(current)
        ? undefined
        : { ...current, sign_in: { ...login, at: now().toISOString() } },
    );
  }
  return seen;
}

/** The run's agent went on, or no longer stands at its sign-in screen. */
export async function clearSignIn(store: Store, id: string): Promise<void> {
  if (store.run(id)?.sign_in === undefined) return;
  await store.updateRun(id, ({ sign_in: _, ...current }) =>
    isRunInProgress(current as Run) ? (current as Run) : undefined,
  );
}

export interface SignedOut {
  /** Why no run starts, for the engine's answers. */
  message: string;
  /** The reason of the ticket's notice (§7.3). */
  reason: string;
  /** A run's own item says so already, so the tickets that wait raise none. */
  shown: boolean;
}

type NodeLogins = Pick<NodeView, "node" | "logins" | "readiness_at">;

/** What the last check found of a login; it looks at the node's own only. */
function checked(view: NodeLogins | undefined, login: AgentLogin) {
  if (login.account !== undefined || login.sandbox !== undefined) return undefined;
  return view?.logins?.find((l) => l.agent === login.agent);
}

/**
 * Whether something since the run's stop shows that its login works: a check
 * that finds one stored since, or a later run with it that got to work.
 */
function worksSince(
  store: Store,
  topology: Topology,
  run: Run,
  view: NodeLogins | undefined,
  now: Date,
): boolean {
  const signIn = run.sign_in as RunSignIn;
  const since = Date.parse(signIn.at);
  const login = checked(view, signIn);
  const usable = login?.state === "valid" || login?.state === "unknown";
  if (usable && login.changed_at !== undefined && Date.parse(login.changed_at) > since) return true;
  const node = nodeName(topology, run.node);
  return store.runs().some((r) => {
    if (Date.parse(r.started_at) <= since || !gotToWork(r, now)) return false;
    if (nodeName(topology, r.node) !== node) return false;
    const profile = resolveProfile(r.profile, store.global, store.project(r.project));
    const used = profile && agentLogin(store, profile, r.account);
    return used !== undefined && sameLogin(used, signIn);
  });
}

/**
 * How long after its start a run that works, and hasn't come to its sign-in
 * screen, counts as one whose login works: it is `working` as soon as its
 * agent is launched, and a refused login shows at the first request.
 */
export const GOT_TO_WORK_MS = 2 * 60_000;

/** Whether a run's agent worked with its login; a blocked one may still be at a question before that. */
function gotToWork(run: Run, now: Date): boolean {
  if (run.sign_in !== undefined) return false;
  return (
    run.submitted_at !== undefined ||
    (run.state === "working" && now.getTime() - Date.parse(run.started_at) >= GOT_TO_WORK_MS) ||
    run.state === "submitted" ||
    run.state === "stopped"
  );
}

/**
 * The runs that hold a login on a node back (§7.8): their agent stands, or
 * ended, at its sign-in screen, their own inbox item is open and says so,
 * and nothing since shows that the login works. So no ticket waits for one
 * without the inbox saying why.
 */
export function signedOutRuns(
  store: Store,
  topology: Topology,
  node: string,
  view: NodeLogins | undefined,
  now: Date,
): Run[] {
  const runs = store
    .runs()
    .filter(
      (r) =>
        r.sign_in !== undefined &&
        nodeName(topology, r.node) === node &&
        !worksSince(store, topology, r, view, now),
    );
  if (runs.length === 0) return [];
  const said = new Map(deriveInbox(inboxInput(store, now)).map((item) => [item.run, item.reason]));
  return runs.filter((r) => said.get(r.id) === signInReason(r.sign_in as RunSignIn, r.node));
}

/**
 * Whether the next node check must look at a node again, however recent the
 * last one (§4.3): a run holds a login there, or came to its sign-in screen
 * since, so what the last check said of it is out of date.
 */
export function signInCheckDue(
  store: Store,
  topology: Topology,
  last: NodeLogins,
  now: Date,
): boolean {
  const at = Date.parse(last.readiness_at ?? "");
  const since = store
    .runs()
    .some(
      (r) =>
        r.sign_in !== undefined &&
        nodeName(topology, r.node) === last.node &&
        Date.parse(r.sign_in.at) >= at,
    );
  return since || signedOutRuns(store, topology, last.node, last, now).length > 0;
}

function nodeName(topology: Topology, name: string): string {
  try {
    return topology.node(name).name;
  } catch {
    return name;
  }
}

/**
 * Whether the login is known to be signed out on the node (§7.8), by the
 * last node check or by a run that stands, or ended, at its sign-in screen.
 * A login the check only didn't find holds nothing back: that is a
 * heuristic (§4.7). `bySeen: false` asks the check alone, for a restart,
 * which is the person's answer to what a run saw.
 */
export function signedOut(
  store: Store,
  topology: Topology,
  reachability: NodesResponse | undefined,
  node: string,
  login: AgentLogin,
  now: Date,
  options: { bySeen?: boolean } = {},
): SignedOut | undefined {
  const view = reachability?.nodes.find((n) => n.node === node);
  const shown =
    options.bySeen !== false &&
    signedOutRuns(store, topology, node, view, now).some((r) =>
      sameLogin(r.sign_in as RunSignIn, login),
    );
  if (!shown && checked(view, login)?.state !== "expired") return undefined;
  return {
    message: signInReason(login, node),
    reason: `${SIGNED_OUT_PREFIX}${signInSubject(login, node)}`,
    shown,
  };
}

/**
 * {@link signedOut} for a run that would start: with the account it would be
 * routed to (§7.11). A run no account fits is the router's to refuse.
 */
export function signedOutFor(
  options: {
    store: Store;
    topology: Topology;
    reachability: NodesResponse | undefined;
  },
  project: Project,
  request: Omit<RouteRunRequest, "profile"> & { profile: string; node: string },
  by: { bySeen?: boolean } = {},
): SignedOut | undefined {
  const { store, topology, reachability } = options;
  const profile = resolveProfile(request.profile, store.global, project);
  if (profile === undefined) return undefined;
  const routing = routeRun(store, project, { ...request, profile });
  if (routing.pooled && !routing.ok) return undefined;
  const login = agentLogin(store, profile, routing.pooled ? routing.routed.account : undefined);
  if (login === undefined) return undefined;
  return signedOut(store, topology, reachability, request.node, login, request.now, by);
}

/**
 * Whether a notice about a signed-out agent still holds: its node's login is
 * still known to be out. A node being checked (left out of `reachability`)
 * keeps its notices until the check has answered.
 */
export function stillSignedOut(reason: string, topology: Topology, nodes: NodesResponse): boolean {
  for (const { name } of topology.nodes) {
    const about = reason === `${SIGNED_OUT_PREFIX}${signInSubject({ agent: "claude" }, name)}`;
    if (!about) continue;
    const view = nodes.nodes.find((n) => n.node === name);
    return view === undefined || checked(view, { agent: "claude" })?.state === "expired";
  }
  return false;
}
