/**
 * Agents that are signed out on a node (§7.8): {@link checkSignIn} notes on a
 * run that its agent stands at its sign-in screen, and {@link signedOut}
 * says whether a login is known not to work on a node, by the node check
 * (§4.7) or by such a run, so no new run starts there with it.
 */
import {
  accountPool,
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

/** Whether the person has dealt with an ended run: cancelled, restarted or taken over (§7.8). */
function dealtWith(store: Store, run: Run): boolean {
  if (run.state === "cancelled" || run.kind === "chat") return true;
  const started = Date.parse(run.started_at);
  const later = store
    .runs()
    .some(
      (r) =>
        r.id !== run.id &&
        r.project === run.project &&
        r.ticket === run.ticket &&
        r.kind === run.kind &&
        Date.parse(r.started_at) > started,
    );
  if (later || run.ticket === null) return later;
  const project = store.project(run.project);
  const status = store.ticket(run.project, run.ticket)?.status;
  const category = project?.workflow.states.find((s) => s.id === status)?.category;
  return category !== "active" && category !== "review";
}

/**
 * Whether a run that saw the sign-in screen still says that its login
 * doesn't work. It stops to once a check finds a login stored since; or,
 * when the person has dealt with the ended run, a check made after its end
 * that finds no missing or expired one.
 */
function stillOut(store: Store, run: Run, view: NodeLogins | undefined): boolean {
  const signIn = run.sign_in as RunSignIn;
  const login = checked(view, signIn);
  const gone = login?.state === "expired" || login?.state === "none";
  if (gone) return true;
  if (login?.changed_at != null && Date.parse(login.changed_at) > Date.parse(signIn.at)) {
    return false;
  }
  if (isRunInProgress(run) || !dealtWith(store, run)) return true;
  const at = view?.readiness_at;
  return at === undefined || Date.parse(at) <= Date.parse(run.ended_at ?? run.started_at);
}

/** The runs on a node whose agent stood at its sign-in screen and whose login isn't known to work again. */
export function signedOutRuns(
  store: Store,
  topology: Topology,
  node: string,
  view: NodeLogins | undefined,
): Run[] {
  return store
    .runs()
    .filter(
      (r) =>
        r.sign_in !== undefined &&
        store.project(r.project) !== undefined &&
        nodeName(topology, r.node) === node &&
        stillOut(store, r, view),
    );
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
  options: { bySeen?: boolean } = {},
): SignedOut | undefined {
  const view = reachability?.nodes.find((n) => n.node === node);
  const shown =
    options.bySeen !== false &&
    signedOutRuns(store, topology, node, view).some((r) =>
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
  return signedOut(store, topology, reachability, request.node, login, by);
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
