/**
 * Model routing (§7.11): a ticket's tier, the model families a review must
 * avoid, and the router, which picks for a run the first account of the pool
 * that is available, has the tier's model and fits the profile's sandbox.
 * Pure: the engine hands in the pool, the marks and the time.
 */
import {
  type Account,
  type AccountPool,
  accountFamily,
  type Decision,
  type Harness,
  type ModelFamilyPolicy,
  type PoolProfile,
  profileHarness,
  profileMisfit,
  type Review,
  type Run,
  type RunKind,
  routedModel,
  TIERS,
  type Ticket,
  type Tier,
  valueProblems,
} from "../model/index.ts";

// ── Tiers ─────────────────────────────────────────────────────────────────────

/** The prefix of the label that sets a ticket's tier, such as `tier:strong`. */
export const TIER_LABEL_PREFIX = "tier:";

/** The labels that lower or raise a ticket's tier one step. */
export const SIZE_SMALL_LABEL = "size:small";
export const SIZE_LARGE_LABEL = "size:large";

/** The tier of planning runs (§7.11). */
export const PLAN_TIER: Tier = "strong";

function shift(tier: Tier, steps: number): Tier {
  const index = Math.min(TIERS.length - 1, Math.max(0, TIERS.indexOf(tier) + steps));
  return TIERS[index] as Tier;
}

/**
 * A ticket's tier (§7.11): the first `tier:<name>` label naming a tier (a
 * `tier:` label naming none, such as `tier:huge`, is ignored), else
 * from its `risk` (`low` gives `light`, `med` or none `standard`, `high`
 * `strong`); then `size:small` lowers it one step and `size:large` raises it
 * one; then `raises` (the ticket's rejected reviews and requested changes,
 * {@link tierRaises}) raise it one step each; never below `light` or above
 * `strong`.
 */
export function ticketTier(ticket: Partial<Pick<Ticket, "labels" | "risk">>, raises = 0): Tier {
  const labels = ticket.labels ?? [];
  const labelled = labels
    .filter((l) => l.startsWith(TIER_LABEL_PREFIX))
    .map((l) => l.slice(TIER_LABEL_PREFIX.length))
    .find((name): name is Tier => (TIERS as readonly string[]).includes(name));
  const base: Tier =
    labelled ?? (ticket.risk === "low" ? "light" : ticket.risk === "high" ? "strong" : "standard");
  const size =
    (labels.includes(SIZE_LARGE_LABEL) ? 1 : 0) - (labels.includes(SIZE_SMALL_LABEL) ? 1 : 0);
  return shift(base, size + Math.max(0, raises));
}

/**
 * How many steps a ticket's rejections raise its tier (§7.11): each rejected
 * agent review (§8.3) and each "Request changes" (§8.4) of the ticket.
 */
export function tierRaises(
  key: string,
  reviews: readonly Pick<Review, "ticket" | "verdict">[],
  decisions: readonly Pick<Decision, "ticket" | "decision">[],
): number {
  return (
    reviews.filter((r) => r.ticket === key && r.verdict === "reject").length +
    decisions.filter((d) => d.ticket === key && d.decision === "changes").length
  );
}

/**
 * A run's tier (§7.11): implementation (and rework) runs take the ticket's
 * tier with its raises, review runs the ticket's without them (so every
 * round is reviewed alike), planning runs {@link PLAN_TIER}. Planning runs
 * are the only kind of run without a ticket; chat runs (§9.3), which take
 * `standard`, aren't a {@link RunKind} yet, and need a case here once they are.
 */
export function runTier(
  kind: RunKind,
  ticket: Partial<Pick<Ticket, "labels" | "risk">> | null,
  raises = 0,
): Tier {
  if (kind === "plan" || ticket === null) return PLAN_TIER;
  return ticketTier(ticket, kind === "implement" ? raises : 0);
}

// ── Review families ───────────────────────────────────────────────────────────

/** The model families that wrote the code a review run reviews (§7.11, §8.1). */
export interface ReviewFamilies {
  /**
   * The families of the ticket's implementation runs started since its latest
   * submitted review, or of all of them when none was submitted.
   */
  all: readonly string[];
  /** The family of its latest implementation run; `undefined` when unknown. */
  latest: string | undefined;
}

/**
 * The families that wrote a ticket's branch (§7.11): its implementation runs
 * (rework and hand-offs included) since its latest submitted review. A run
 * without an `account`, or whose account is no longer in the pool, adds no
 * family.
 */
export function reviewFamilies(
  key: string,
  runs: readonly Pick<Run, "kind" | "ticket" | "started_at" | "account">[],
  reviews: readonly Pick<Review, "ticket" | "round" | "submitted">[],
  pool: AccountPool,
): ReviewFamilies {
  const familyOf = (run: Pick<Run, "account">): string | undefined => {
    const entry = pool.accounts.find((a) => a.name === run.account);
    return entry === undefined ? undefined : accountFamily(entry.account);
  };
  const implementation = runs
    .filter((r) => r.kind === "implement" && r.ticket === key)
    .sort((a, b) => Date.parse(a.started_at) - Date.parse(b.started_at));
  const reviewed = reviews
    .filter((r) => r.ticket === key)
    .reduce<number | undefined>((latest, r) => {
      const at = Date.parse(r.submitted);
      return latest === undefined || at > latest ? at : latest;
    }, undefined);
  const since =
    reviewed === undefined
      ? implementation
      : implementation.filter((r) => Date.parse(r.started_at) >= reviewed);
  const all = [...new Set(since.map(familyOf).filter((f): f is string => f !== undefined))].sort();
  const last = implementation.at(-1);
  return { all, latest: last === undefined ? undefined : familyOf(last) };
}

// ── The router ────────────────────────────────────────────────────────────────

/** An account marked unavailable after a usage limit, until a time (§7.11). */
export interface AccountMark {
  account: string;
  /** ISO time from which it is available again. */
  until: string;
}

/** The account a mark makes unavailable at `now`, with until when; `undefined` when available. */
export function markedUntil(
  account: string,
  marks: readonly AccountMark[],
  now: Date,
): string | undefined {
  let latest: string | undefined;
  for (const mark of marks) {
    if (mark.account !== account) continue;
    if (Date.parse(mark.until) <= now.getTime()) continue;
    if (latest === undefined || Date.parse(mark.until) > Date.parse(latest)) latest = mark.until;
  }
  return latest;
}

export interface RouteRequest {
  pool: AccountPool;
  /** The run's tier ({@link runTier}). */
  tier: Tier;
  /** The run's profile: pinned when it sets `model`, routed by tier otherwise. */
  profile: PoolProfile;
  marks?: readonly AccountMark[] | undefined;
  now: Date;
  /** `[review] model_family`, for a review run; `any` by default. */
  modelFamily?: ModelFamilyPolicy | undefined;
  /** For a review run: the families that wrote the code ({@link reviewFamilies}). */
  families?: ReviewFamilies | undefined;
}

/** The account chosen for a run, and what it runs. */
export interface RoutedRun {
  account: string;
  harness: Harness;
  family: string;
  model: string;
  effort?: string;
  tier: Tier;
}

export type Route =
  | ({ ok: true } & RoutedRun)
  /** Accounts fit, but all are marked: the run waits until the earliest is available. */
  | { ok: false; waiting: true; until: string; message: string }
  /** No account of the pool could ever take the run: a configuration error. */
  | { ok: false; waiting: false; message: string };

type Choice =
  | { fits: true; name: string; account: Account; model: string; effort: string | undefined }
  | { fits: false; name: string; why: string };

/** What `account` runs for the request, or why it can't take it whatever its marks. */
function choose(name: string, account: Account, request: RouteRequest): Choice {
  const { profile, tier } = request;
  const misfit = profileMisfit(account, profile);
  if (misfit !== undefined) return { fits: false, name, why: misfit };
  let model: string;
  let effort: string | undefined;
  if (profile.model !== undefined) {
    model = profile.model;
    effort = profile.effort;
  } else {
    const entry = request.pool.tiers[tier]?.[account.provider];
    if (entry === undefined) {
      return { fits: false, name, why: `[tiers.${tier}] has no entry for ${account.provider}` };
    }
    if (account.models !== undefined && !account.models.includes(entry.model)) {
      return { fits: false, name, why: `its models don't list ${entry.model}` };
    }
    model = routedModel(account, entry.model);
    effort = entry.effort ?? profile.effort;
  }
  const problems = valueProblems(account.harness, model, effort);
  if (problems.length > 0) {
    return { fits: false, name, why: problems.map((p) => p.message).join("; ") };
  }
  return { fits: true, name, account, model, effort };
}

/**
 * Narrows the accounts that fit a review run to those of another family than
 * the code's (§7.11): outside every family that wrote it; when no account
 * that fits the run (tier, `models`, sandbox; whatever its marks) is, outside
 * the latest run's family; when that is unknown, any.
 */
function otherFamilies<T extends { account: Account }>(
  fitting: readonly T[],
  request: RouteRequest,
): { accounts: readonly T[]; avoided: readonly string[] } {
  const families = request.families;
  if (request.modelFamily !== "different" || families === undefined) {
    return { accounts: fitting, avoided: [] };
  }
  const outside = (avoid: readonly string[]) =>
    fitting.filter((f) => !avoid.includes(accountFamily(f.account)));
  const all = outside(families.all);
  if (all.length > 0 || families.latest === undefined) {
    return all.length > 0
      ? { accounts: all, avoided: families.all }
      : { accounts: fitting, avoided: [] };
  }
  return { accounts: outside([families.latest]), avoided: [families.latest] };
}

/**
 * Picks a run's account (§7.11): the first account in `[pool] order` that is
 * available (no mark, or its mark's time has passed); has the tier's entry
 * for its provider, allowed by its `models` (or, for a pinned profile, has
 * the profile's harness and allows its model); fits the profile's sandbox;
 * and, for a review run with `model_family = "different"`, is of another
 * family than the code's ({@link reviewFamilies}). With it come the model
 * and effort the run uses: the tier entry's (the provider put in front for
 * OpenCode), the profile's `effort` when the entry gives none.
 *
 * When accounts fit but all are marked, the run waits until the earliest of
 * their marks; when none fits at all, the message says why for each.
 */
export function route(request: RouteRequest): Route {
  const choices = request.pool.accounts.map(({ name, account }) => choose(name, account, request));
  const fitting = choices.filter((c): c is Extract<Choice, { fits: true }> => c.fits);
  const { accounts, avoided } = otherFamilies(fitting, request);
  if (accounts.length === 0) {
    const why =
      fitting.length > 0
        ? `every account that fits is of the family ${avoided.join(" or ")}, which wrote the code under review`
        : choices.map((c) => `${c.name}: ${c.fits ? "fits" : c.why}`).join("; ") ||
          "the pool has no accounts";
    return { ok: false, waiting: false, message: `no account fits: ${why}` };
  }
  const marks = request.marks ?? [];
  let earliest: { name: string; until: string } | undefined;
  for (const choice of accounts) {
    const until = markedUntil(choice.name, marks, request.now);
    if (until === undefined) {
      return {
        ok: true,
        account: choice.name,
        harness: choice.account.harness,
        family: accountFamily(choice.account),
        model: choice.model,
        ...(choice.effort !== undefined ? { effort: choice.effort } : {}),
        tier: request.tier,
      };
    }
    if (earliest === undefined || Date.parse(until) < Date.parse(earliest.until)) {
      earliest = { name: choice.name, until };
    }
  }
  const first = earliest as { name: string; until: string };
  return {
    ok: false,
    waiting: true,
    until: first.until,
    message: `every account that fits is out until ${first.until} (${first.name} is the first available again)`,
  };
}

/**
 * The profile a routed run starts with (§7.11): the profile's `argv` when its
 * harness is the account's, otherwise the account's harness alone, so flags
 * written for one harness never reach another; and the route's model and
 * effort. `task`, `sandbox` and `prompt` stay the profile's.
 */
export function routedProfile<
  P extends { argv: string[]; model?: string | undefined; effort?: string | undefined },
>(profile: P, routed: Pick<RoutedRun, "harness" | "model" | "effort">): P {
  const { effort: _, ...rest } = profile;
  return {
    ...rest,
    argv: profileHarness(profile) === routed.harness ? [...profile.argv] : [routed.harness],
    model: routed.model,
    ...(routed.effort !== undefined ? { effort: routed.effort } : {}),
  } as P;
}
