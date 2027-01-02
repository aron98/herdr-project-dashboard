/**
 * Routing runs to the account pool (§7.11): which account, model and effort a
 * run uses, by its kind, its ticket's tier and its profile, and the
 * environment that points the harness at the account's credentials.
 */
import {
  type AccountMark,
  type AccountWait,
  accountPool,
  type Handoff,
  type HandoffWait,
  handoffText,
  type Project,
  type ResolvedProfile,
  type Route,
  type RoutedRun,
  type Run,
  type RunKind,
  reviewFamilies,
  route,
  routedProfile,
  runTier,
  type Ticket,
  tierRaises,
} from "@herdr-board/core";
import type { NodeRuntime } from "../runtime/types.ts";
import type { Store } from "../store/store.ts";
import { expandHome } from "./checkout.ts";

/** Why a run can't start for want of an account (§7.11); the API's `accounts_exhausted`. */
export class AccountsExhaustedError extends Error {
  override readonly name = "AccountsExhaustedError";
  readonly code = "accounts_exhausted";
  constructor(
    message: string,
    /** When an account that fits is available again; `undefined` when none ever fits. */
    readonly until: string | undefined,
  ) {
    super(message);
  }
}

/** A routed run: its account, model, effort and tier, and the profile it starts with. */
export interface AccountRouting {
  routed: RoutedRun;
  /** The profile with the account's harness, model and effort ({@link routedProfile}). */
  profile: ResolvedProfile;
  /** The account's `env`, its leading `~` not yet expanded ({@link accountEnv}). */
  env: Readonly<Record<string, string>>;
}

export type Routing =
  /** No account pool: the run uses its profile as it is (§7.11). */
  | { pooled: false }
  | ({ pooled: true; ok: true } & AccountRouting)
  | { pooled: true; ok: false; route: Extract<Route, { ok: false }> };

export interface RouteRunRequest {
  kind: RunKind;
  /** `null` for a planning run. */
  ticket: Pick<Ticket, "key" | "labels" | "risk"> | null;
  profile: ResolvedProfile;
  now: Date;
  /** Accounts marked after a usage limit (§7.11). */
  marks?: readonly AccountMark[] | undefined;
}

/**
 * Routes a run (§7.11): without `[accounts.*]` nothing applies; otherwise the
 * router's choice for the run's kind and tier, the profile and the marks,
 * and for a review run the families that wrote the ticket's code.
 */
export function routeRun(store: Store, project: Project, request: RouteRunRequest): Routing {
  const global = store.global;
  const pool = global ? accountPool(global) : undefined;
  if (pool === undefined) return { pooled: false };
  const { kind, ticket, profile, now } = request;
  const key = ticket?.key;
  const raises =
    key === undefined
      ? 0
      : tierRaises(key, store.reviews(project.slug), store.decisions(project.slug));
  const runs = store.runs().filter((r) => r.project === project.slug);
  const result = route({
    pool,
    tier: runTier(kind, ticket, raises),
    profile,
    marks: request.marks,
    now,
    modelFamily: project.review?.model_family ?? global?.review?.model_family,
    ...(kind === "review" && key !== undefined
      ? { families: reviewFamilies(key, runs, store.reviews(project.slug), pool) }
      : {}),
  });
  if (!result.ok) return { pooled: true, ok: false, route: result };
  const { ok: _, ...routed } = result;
  const account = pool.accounts.find((a) => a.name === routed.account)?.account;
  return {
    pooled: true,
    ok: true,
    routed,
    profile: routedProfile(profile, routed),
    env: account?.env ?? {},
  };
}

/**
 * Routes a run that is about to start: the routing, or `undefined` without a
 * pool. Throws an {@link AccountsExhaustedError} when no account fits now.
 */
export function requireAccount(
  store: Store,
  project: Project,
  request: RouteRunRequest,
): AccountRouting | undefined {
  const routing = routeRun(store, project, request);
  if (!routing.pooled) return undefined;
  if (!routing.ok) {
    const { route: failed } = routing;
    throw new AccountsExhaustedError(failed.message, failed.waiting ? failed.until : undefined);
  }
  return routing;
}

/**
 * Why a run waits for an account now (§7.11): the router's refusal, or
 * `undefined` when the run can start (or there is no pool). A profile that
 * doesn't resolve is left to the start, which fails the run with why.
 */
export function accountWait(
  store: Store,
  project: Project,
  request: Omit<RouteRunRequest, "profile"> & { profile: ResolvedProfile | undefined },
): Extract<Route, { ok: false }> | undefined {
  if (request.profile === undefined) return undefined;
  const routing = routeRun(store, project, { ...request, profile: request.profile });
  if (!routing.pooled || routing.ok) return undefined;
  return routing.route;
}

/**
 * A run that no account of the pool could ever take (§7.11): a
 * configuration error that validation should have caught. The dispatcher
 * passes over it, as over one that waits, and reports it.
 */
export interface Unroutable {
  ticket: string;
  kind: RunKind;
  message: string;
}

/** Something that waits for an account, before the inbox gives it its `since` (§11). */
export type PendingWait = Omit<AccountWait, "since">;

/** Where the planners note runs that can't be routed (§7.11). */
export interface RoutingNotes {
  /** Collects the runs no account could ever take; the caller reports them. */
  unroutable?: Unroutable[] | undefined;
  /** Collects the runs that wait for an account, for the `accounts_exhausted` item. */
  accountWaits?: PendingWait[] | undefined;
}

/**
 * Notes a ticket's run the router refused (§7.11): in `unroutable` when no
 * account could ever take it, in `accountWaits` when it waits for one.
 * Returns the refusal.
 */
export function noteUnroutable(
  notes: RoutingNotes,
  project: string,
  ticket: Pick<Ticket, "key" | "title">,
  kind: RunKind,
  refused: Extract<Route, { ok: false }> | undefined,
): Extract<Route, { ok: false }> | undefined {
  if (refused === undefined) return undefined;
  if (!refused.waiting) {
    notes.unroutable?.push({ ticket: ticket.key, kind, message: refused.message });
  } else {
    notes.accountWaits?.push({
      project,
      ticket: ticket.key,
      title: ticket.title,
      run_kind: kind,
      run: null,
      handoff: false,
      until: refused.until,
    });
  }
  return refused;
}

/** What a run records of its routing (§5.3). */
export function routingRecord(
  routing: AccountRouting | undefined,
): { account: string; model: string; effort?: string; tier: RoutedRun["tier"] } | object {
  if (routing === undefined) return {};
  const { account, model, effort, tier } = routing.routed;
  return { account, model, ...(effort !== undefined ? { effort } : {}), tier };
}

/**
 * The account's `env` for a run's terminal on `node` (§7.11): a value with a
 * leading `~` is under that node's home. The values are references to the
 * credentials (a folder), never the credentials themselves.
 */
export async function accountEnv(
  runtime: NodeRuntime,
  node: string,
  env: Readonly<Record<string, string>>,
): Promise<Record<string, string>> {
  const entries = Object.entries(env);
  if (!entries.some(([, value]) => value === "~" || value.startsWith("~/"))) {
    return Object.fromEntries(entries);
  }
  const result = await runtime.exec(node, ["sh", "-c", 'printf "%s" "$HOME"']);
  const home = result.stdout.trim();
  if (result.code !== 0 || !home.startsWith("/")) {
    throw new Error(`the account's env needs the home folder on ${node}, which it has none of`);
  }
  return Object.fromEntries(entries.map(([name, value]) => [name, expandHome(value, home)]));
}

// ── Hand-offs (§7.11) ─────────────────────────────────────────────────────────

/** The hand-off note's facts (§7.11): the account and model the old run used. */
export function handoffOf(run: Run): Handoff {
  return { account: run.limit?.account ?? run.account ?? "unknown", model: run.model };
}

/** The hand-off note, as `.board/ticket.md` carries it (§7.11). */
export function handoffNote(from: Run): string {
  return handoffText(from.kind, from.ticket, handoffOf(from));
}

/** What a run's waiting hand-off waits for, as the views show it (§7.11, §7.8). */
export function handoffWait(run: Run, wait: Pick<AccountWait, "until"> | undefined): HandoffWait {
  return {
    until: wait?.until ?? null,
    ...(run.handoff_held !== undefined ? { reason: run.handoff_held } : {}),
  };
}

/**
 * Records a hand-off on the run it took over from (`handed_off_to`), as soon
 * as the new run is written, so it is never started twice.
 */
export async function linkHandoff(store: Store, from: Run, to: Run): Promise<void> {
  await store.updateRun(from.id, (current) => {
    const earlier = current.handed_off_to;
    if (earlier !== undefined && store.run(earlier)?.dropped !== true) return undefined;
    const { handoff_held: _, ...rest } = current;
    return { ...rest, handed_off_to: to.id } as Run;
  });
}

/**
 * The accounts' `env` values that are paths (one starting with `~` or `/`),
 * which the node check looks for on every worker (§7.11).
 */
export function accountEnvPaths(
  global:
    | { accounts?: Record<string, { env?: Record<string, string> | undefined }> | undefined }
    | undefined,
): { account: string; name: string; value: string }[] {
  return Object.entries(global?.accounts ?? {}).flatMap(([account, { env }]) =>
    Object.entries(env ?? {})
      .filter(([, value]) => value.startsWith("~") || value.startsWith("/"))
      .map(([name, value]) => ({ account, name, value })),
  );
}
