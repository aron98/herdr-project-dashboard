/**
 * The account pool and the tiers (§7.11, §12.1): `[accounts.<name>]`,
 * `[pool] order` and `[tiers.<tier>]` in the global config, what each
 * account fits, and the checks that keep a routed run from starting only to
 * fail in its terminal.
 */
import { z } from "zod";
import { DurationSchema, IdSchema, uniqueItems } from "./common.ts";
import { HARNESS_EFFORTS, HARNESSES, type Harness, harnessOf, valueProblems } from "./harness.ts";

// ── Tiers ─────────────────────────────────────────────────────────────────────

/** How strong a model a ticket needs, weakest first (§7.11). */
export const TIERS = ["light", "standard", "strong"] as const;
export const TierSchema = z.enum(TIERS);
export type Tier = z.infer<typeof TierSchema>;

/** A tier's model, and optionally its reasoning effort, for one provider. */
export const TierEntrySchema = z.strictObject({
  model: z.string().min(1),
  effort: z.string().min(1).optional(),
});
export type TierEntry = z.infer<typeof TierEntrySchema>;

const ProviderEntriesSchema = z.record(IdSchema, TierEntrySchema);

/** `[tiers.<tier>]`: each tier's entry per provider. */
export const TiersSchema = z.strictObject({
  light: ProviderEntriesSchema.optional(),
  standard: ProviderEntriesSchema.optional(),
  strong: ProviderEntriesSchema.optional(),
});
export type Tiers = z.infer<typeof TiersSchema>;

// ── Accounts ──────────────────────────────────────────────────────────────────

export const ACCOUNT_KINDS = ["subscription", "api"] as const;
export const AccountKindSchema = z.enum(ACCOUNT_KINDS);
export type AccountKind = z.infer<typeof AccountKindSchema>;

/** The review policy for model families (`[review] model_family`, §8.1). */
export const MODEL_FAMILY_POLICIES = ["any", "different"] as const;
export const ModelFamilyPolicySchema = z.enum(MODEL_FAMILY_POLICIES);
export type ModelFamilyPolicy = z.infer<typeof ModelFamilyPolicySchema>;

/** An account's usage windows when it names none (§7.11). */
export const DEFAULT_ACCOUNT_LIMITS: readonly string[] = ["5h"];

/**
 * The variable that moves each harness's config home, which omac follows: it
 * grants that folder to the sandbox and passes the variable on to the
 * harness, and strips every other variable (§7.9, §7.11). OpenCode has none
 * omac follows.
 */
export const OMAC_HOME_ENV: Readonly<Record<Harness, string | null>> = {
  claude: "CLAUDE_CONFIG_DIR",
  opencode: null,
};

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SECRET_SUFFIXES = ["_KEY", "_TOKEN", "_SECRET", "_PASSWORD"];
const ENGINE_PREFIXES = ["BOARD_", "GIT_AUTHOR_", "GIT_COMMITTER_"];

/** Why an account can't set the environment variable `name`; `undefined` when it can (§7.11). */
export function envNameProblem(name: string): string | undefined {
  if (!ENV_NAME_PATTERN.test(name)) return `${JSON.stringify(name)} isn't a variable name`;
  const upper = name.toUpperCase();
  const suffix = SECRET_SUFFIXES.find((s) => upper.endsWith(s));
  if (suffix !== undefined) {
    return (
      `${name} looks like a secret (it ends in ${suffix}): an account holds only a reference to its ` +
      "credentials; put the key in the harness's own configuration on the node, in the folder env points to (§7.11)"
    );
  }
  const prefix = ENGINE_PREFIXES.find((p) => upper.startsWith(p));
  if (prefix !== undefined) {
    return `${name} is named like a variable the engine sets itself (${prefix}*, §7.6)`;
  }
  return undefined;
}

export const AccountSchema = z
  .strictObject({
    /** Who serves it, a name the tiers use, such as `anthropic` or `openai`. */
    provider: IdSchema,
    kind: AccountKindSchema,
    /** The harness that uses it. */
    harness: z.enum(HARNESSES),
    /** Its models' family, for the review policy (§8.1); its `provider` by default. */
    family: IdSchema.optional(),
    /** The models it may run, as the tiers name them; any of its provider's without it. */
    models: z
      .array(z.string().min(1))
      .min(1)
      .superRefine((models, ctx) => uniqueItems(models, ctx))
      .optional(),
    /** Its usage windows, used when a limit message gives no reset time. */
    limits: z
      .array(DurationSchema)
      .min(1)
      .superRefine((limits, ctx) => uniqueItems(limits, ctx))
      .optional(),
    use_extra_usage: z.boolean().optional(),
    /**
     * Variables that point the harness at the account's credentials on the
     * run's node, such as `CLAUDE_CONFIG_DIR`; a leading `~` is that node's home.
     */
    env: z
      .record(
        z.string().superRefine((name, ctx) => {
          const problem = envNameProblem(name);
          if (problem !== undefined) ctx.addIssue({ code: "custom", message: problem });
        }),
        z.string().min(1),
      )
      .optional(),
  })
  .superRefine((account, ctx) => {
    if (account.use_extra_usage !== undefined && account.kind !== "subscription") {
      ctx.addIssue({
        code: "custom",
        message: "use_extra_usage is for subscriptions only (§7.11)",
        path: ["use_extra_usage"],
      });
    }
  });
export type Account = z.infer<typeof AccountSchema>;

/** `[pool]`: the order the router tries the accounts in. */
export const PoolSchema = z.strictObject({
  order: z.array(IdSchema).superRefine((order, ctx) => uniqueItems(order, ctx)),
});
export type Pool = z.infer<typeof PoolSchema>;

/** An account's family (§8.1): its `family`, else its `provider`. */
export function accountFamily(account: Pick<Account, "family" | "provider">): string {
  return account.family ?? account.provider;
}

/**
 * The model an account runs for a tier entry's or a profile's `model`: an
 * `opencode` account runs `<provider>/<model>`, with its provider put in
 * front when the model has no `/`; a `claude` account runs it as it is.
 */
export function routedModel(account: Pick<Account, "harness" | "provider">, model: string): string {
  if (account.harness === "opencode" && !model.includes("/")) return `${account.provider}/${model}`;
  return model;
}

/** The pool as the router reads it: the accounts in `[pool] order`. */
export interface AccountPool {
  /** In `[pool] order`. */
  accounts: readonly { name: string; account: Account }[];
  tiers: Tiers;
}

/**
 * The pool of the global config, or `undefined` without `[accounts.*]`, when
 * nothing of §7.11 applies. Accounts the order doesn't list are left out
 * (validation rejects such a config).
 */
export function accountPool(config: {
  accounts?: Record<string, Account> | undefined;
  pool?: Pool | undefined;
  tiers?: Tiers | undefined;
}): AccountPool | undefined {
  const accounts = config.accounts ?? {};
  if (Object.keys(accounts).length === 0) return undefined;
  return {
    accounts: (config.pool?.order ?? [])
      .filter((name) => Object.hasOwn(accounts, name))
      .map((name) => ({ name, account: accounts[name] as Account })),
    tiers: config.tiers ?? {},
  };
}

/**
 * Why an account doesn't fit a profile's sandbox (§7.11); `undefined` when it
 * does. Without a sandbox, only Claude Code takes a model (§12.1). In omac,
 * only the harness's config-home variable reaches the harness
 * ({@link OMAC_HOME_ENV}), so an account whose `env` sets anything else
 * would run on other credentials than its own.
 */
export function sandboxMisfit(
  account: Pick<Account, "harness" | "env">,
  sandbox: "none" | "omac" | undefined,
): string | undefined {
  if (sandbox === "omac") {
    const home = OMAC_HOME_ENV[account.harness];
    const other = Object.keys(account.env ?? {}).filter((name) => name !== home);
    if (other.length === 0) return undefined;
    const reach = home === null ? "no variable" : `only ${home}`;
    return `its env sets ${other.join(", ")}, but in omac ${reach} reaches ${account.harness}`;
  }
  if (account.harness !== "claude") {
    return `its harness is ${account.harness}, which takes a model only in omac (§12.1)`;
  }
  return undefined;
}

/** What {@link profilePoolProblems} reads of a profile. */
export interface PoolProfile {
  argv: readonly string[];
  sandbox?: "none" | "omac" | undefined;
  model?: string | undefined;
  effort?: string | undefined;
}

/** The harness a profile runs: the base name of `argv[0]`. */
export function profileHarness(profile: Pick<PoolProfile, "argv">): Harness | undefined {
  return harnessOf(profile.argv[0] ?? "");
}

/**
 * Why an account can't take a profile's runs whatever the tier (§7.11):
 * its sandbox, and for a profile pinned to a `model`, its harness and
 * `models`. `undefined` when it can.
 */
export function profileMisfit(account: Account, profile: PoolProfile): string | undefined {
  const sandbox = sandboxMisfit(account, profile.sandbox);
  if (sandbox !== undefined) return sandbox;
  if (profile.model === undefined) return undefined;
  const harness = profileHarness(profile);
  if (harness !== account.harness) {
    return `the profile is pinned to ${profile.model} on ${harness ?? profile.argv[0]}, and the account's harness is ${account.harness}`;
  }
  if (account.models !== undefined && !account.models.includes(profile.model)) {
    return `its models don't list ${profile.model}`;
  }
  return undefined;
}

/** Whether `account` has an entry for `tier` that its `models` allow (§7.11). */
function takesTier(pool: AccountPool, account: Account, tier: Tier): boolean {
  const entry = pool.tiers[tier]?.[account.provider];
  return entry !== undefined && (account.models?.includes(entry.model) ?? true);
}

/** An account that could take a run, whatever its marks, and what it would run. */
export interface Candidate {
  name: string;
  account: Account;
  model: string;
  effort: string | undefined;
}

/** What {@link candidates} finds of each account: a candidate, or why it can't take the run. */
export type Fit = ({ fits: true } & Candidate) | { fits: false; name: string; why: string };

/**
 * What each account of the pool, in `[pool] order`, would run for a run of
 * `profile` at `tier`, whatever its marks (§7.11), or why it can't take it:
 * it fits the profile's sandbox; for a pinned profile, has its harness and
 * allows its model; for a routed one, has the tier's entry for its provider,
 * allowed by its `models`; and its harness takes the model and effort. The
 * router ({@link route}) and config validation both start from this, so they
 * can't disagree on which accounts could take a run.
 */
export function candidates(pool: AccountPool, profile: PoolProfile, tier: Tier): Fit[] {
  return pool.accounts.map(({ name, account }): Fit => {
    const misfit = profileMisfit(account, profile);
    if (misfit !== undefined) return { fits: false, name, why: misfit };
    let model: string;
    let effort: string | undefined;
    if (profile.model !== undefined) {
      model = profile.model;
      effort = profile.effort;
    } else {
      const entry = pool.tiers[tier]?.[account.provider];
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
  });
}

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
 * Narrows the candidates of a review run to those of another family than the
 * code's (§7.11, §8.1), for `model_family = "different"`: those outside every
 * family that wrote it; when none is, those outside the latest run's family
 * (which may be none at all: then no account fits, and the review can't be
 * routed); when that family is unknown, all of them. `avoided` is the
 * families left out. With `"any"` (or no families), all of them.
 */
export function otherFamilies<T extends { account: Account }>(
  fitting: readonly T[],
  policy: ModelFamilyPolicy | undefined,
  families: ReviewFamilies | undefined,
): { accounts: readonly T[]; avoided: readonly string[] } {
  if (policy !== "different" || families === undefined) {
    return { accounts: fitting, avoided: [] };
  }
  const outside = (avoid: readonly string[]) =>
    fitting.filter((f) => !avoid.includes(accountFamily(f.account)));
  const all = outside(families.all);
  if (all.length > 0) return { accounts: all, avoided: families.all };
  if (families.latest === undefined) return { accounts: fitting, avoided: [] };
  return { accounts: outside([families.latest]), avoided: [families.latest] };
}

/** A profile, by name, as {@link reviewPolicyProblems} reads it. */
export interface NamedProfile {
  name: string;
  profile: PoolProfile;
}

/**
 * The families whose accounts could run an implementation (rework and
 * hand-offs included) with one of `implementers`, at any tier, whatever
 * their marks (§7.11): the families a review run may have to avoid.
 */
export function implementationFamilies(
  pool: AccountPool,
  implementers: readonly PoolProfile[],
): string[] {
  const families = new Set<string>();
  for (const profile of implementers) {
    for (const tier of TIERS) {
      for (const fit of candidates(pool, profile, tier)) {
        if (fit.fits) families.add(accountFamily(fit.account));
      }
    }
  }
  return [...families].sort();
}

/**
 * Why a review policy can't be met for some review the pool's runs could
 * lead to (§7.11, §8.1); empty when it can. With `model_family =
 * "different"`, for each review profile and tier, and each family an
 * implementation could have run on ({@link implementationFamilies}) as the
 * latest one, the router's own narrowing ({@link otherFamilies}) of the
 * accounts that could take the review ({@link candidates}) must leave one:
 * otherwise that review never starts. The code may have been written by
 * every possible family, so each is avoided first; the router then falls
 * back to the latest one alone, so a review profile needs, for each tier, an
 * account of a family other than each implementation family. A profile or
 * tier no account takes at all is reported elsewhere
 * ({@link profilePoolProblems}, {@link poolProblems}), not here.
 */
export function reviewPolicyProblems(
  pool: AccountPool,
  policy: ModelFamilyPolicy | undefined,
  reviewers: readonly NamedProfile[],
  implementers: readonly PoolProfile[],
): string[] {
  if (policy !== "different") return [];
  const written = implementationFamilies(pool, implementers);
  const problems: string[] = [];
  for (const { name, profile } of reviewers) {
    // A pinned profile's candidates are the same for every tier.
    const tiers = profile.model === undefined ? TIERS : TIERS.slice(0, 1);
    // By the latest family: the tiers it fails at, and the accounts that fit them.
    const failing = new Map<string, { tiers: Tier[]; names: Set<string> }>();
    for (const tier of tiers) {
      const fitting = candidates(pool, profile, tier).filter(
        (f): f is Extract<Fit, { fits: true }> => f.fits,
      );
      if (fitting.length === 0) continue;
      for (const latest of written) {
        const { accounts } = otherFamilies(fitting, policy, { all: written, latest });
        if (accounts.length > 0) continue;
        const entry = failing.get(latest) ?? { tiers: [], names: new Set<string>() };
        entry.tiers.push(tier);
        for (const f of fitting) entry.names.add(f.name);
        failing.set(latest, entry);
      }
    }
    if (failing.size > 0) {
      const why = [...failing].map(([latest, { tiers: at, names }]) => {
        const where =
          profile.model === undefined
            ? ` at the tier${at.length > 1 ? "s" : ""} ${at.join(", ")}`
            : "";
        return `after an implementation on ${latest}, every account that fits it${where} (${[...names].join(", ")}) is of that family`;
      });
      problems.push(
        `model_family = "different" can't be met for reviews with profile ${name}: ${why.join("; ")}; ` +
          `add an account of another family that fits ${name}, give ${name} a sandbox more accounts fit, ` +
          `or set model_family = "any" (§7.11, §8.1)`,
      );
    }
  }
  return problems;
}

export interface PoolProblem {
  path: (string | number)[];
  message: string;
}

/**
 * What is wrong with a profile in the pool (§7.11): a routed profile (no
 * `model`) with `--model` or `--effort` in its `argv`; no account of the
 * pool that could take its runs (for a `builtin` one, the message says to
 * redefine it); for a routed profile, a tier that accounts take but none
 * that fits the profile; or an `effort` that the harness of an account it
 * could be routed to refuses. Paths are relative to the profile.
 */
export function profilePoolProblems(
  pool: AccountPool,
  name: string,
  profile: PoolProfile,
  options: { builtin?: boolean } = {},
): PoolProblem[] {
  const problems: PoolProblem[] = [];
  if (profile.model === undefined) {
    for (const flag of ["--model", "--effort"]) {
      if (profile.argv.slice(1).some((a) => a === flag || a.startsWith(`${flag}=`))) {
        problems.push({
          path: ["argv"],
          message: `profile ${name} is routed by tier, so the router sets ${flag}; remove it from argv (§7.11)`,
        });
      }
    }
  }
  const fitting = pool.accounts.filter(
    ({ account }) => profileMisfit(account, profile) === undefined,
  );
  if (fitting.length === 0) {
    const why = pool.accounts
      .map(({ name: account, account: a }) => `${account}: ${profileMisfit(a, profile)}`)
      .join("; ");
    // A built-in profile is checked whether or not a workflow uses it, so
    // the message says how to make the pool's accounts fit it.
    const fix = options.builtin
      ? `; ${name} is a built-in profile (Claude Code, sandbox = "none"): redefine [agents.${name}] ` +
        "with a sandbox and harness the pool's accounts fit"
      : "";
    problems.push({
      path: [],
      message: `no account of the pool fits profile ${name} (${why})${fix} (§7.11)`,
    });
    return problems;
  }
  if (profile.model === undefined) {
    for (const tier of TIERS) {
      // A tier no account takes at all is the pool's problem ({@link poolProblems}).
      if (!pool.accounts.some(({ account }) => takesTier(pool, account, tier))) continue;
      if (fitting.some(({ account }) => takesTier(pool, account, tier))) continue;
      problems.push({
        path: [],
        message:
          `no account that fits profile ${name} can take the tier ${tier}: ` +
          `[tiers.${tier}] has no entry their models allow for ${[...new Set(fitting.map(({ account }) => account.provider))].join(", ")} (§7.11)`,
      });
    }
  }
  if (profile.model === undefined && profile.effort !== undefined) {
    for (const { name: account, account: a } of fitting) {
      if (!HARNESS_EFFORTS[a.harness].includes(profile.effort)) {
        problems.push({
          path: ["effort"],
          message:
            `profile ${name} may be routed to account ${account}, whose harness ${a.harness} takes the effort ` +
            `${HARNESS_EFFORTS[a.harness].join(", ")}, not ${JSON.stringify(profile.effort)} (§7.11)`,
        });
      }
    }
  }
  if (problems.length > 0) return problems;
  // Whatever the checks above didn't name: the router's own test of an
  // account ({@link candidates}) must leave one for every tier (once for a
  // pinned profile), so validation and the router can't disagree.
  const tiers =
    profile.model === undefined
      ? TIERS.filter((tier) => pool.accounts.some(({ account }) => takesTier(pool, account, tier)))
      : TIERS.slice(0, 1);
  for (const tier of tiers) {
    const fits = candidates(pool, profile, tier);
    if (fits.some((f) => f.fits)) continue;
    const where = profile.model === undefined ? ` at the tier ${tier}` : "";
    problems.push({
      path: [],
      message: `no account of the pool can run profile ${name}${where} (${fits
        .map((f) => `${f.name}: ${f.fits ? "fits" : f.why}`)
        .join("; ")}) (§7.11)`,
    });
  }
  return problems;
}

/** What {@link poolProblems} reads of the global config. */
export interface PoolConfig {
  accounts?: Record<string, Account> | undefined;
  pool?: Pool | undefined;
  tiers?: Tiers | undefined;
  review?: { model_family?: ModelFamilyPolicy | undefined } | undefined;
  /** The profiles to check against the pool, built-in ones included. */
  profiles?: Record<string, PoolProfile> | undefined;
  /** Which of `profiles` are built-in ones the config doesn't replace. */
  builtins?: readonly string[] | undefined;
  /**
   * The profiles of `profiles` that run implementations and reviews, for the
   * review policy ({@link reviewPolicyProblems}); the default workflow's
   * `implementer` and `reviewer` by default (§6.4).
   */
  roles?: WorkflowRoles | undefined;
}

/** The profiles a workflow's runs use, by name: for implementation (and rework) and for review. */
export interface WorkflowRoles {
  implementers: readonly string[];
  reviewers: readonly string[];
}

/** The default workflow's roles (§6.4): `implementer` implements, `reviewer` reviews. */
export const DEFAULT_ROLES: WorkflowRoles = {
  implementers: ["implementer"],
  reviewers: ["reviewer"],
};

/**
 * {@link reviewPolicyProblems} for the profiles `roles` names in `profiles`
 * (a name `profiles` lacks is the workflow's problem, not the pool's).
 */
function rolePolicyProblems(
  pool: AccountPool,
  policy: ModelFamilyPolicy | undefined,
  profiles: Readonly<Record<string, PoolProfile>>,
  roles: WorkflowRoles,
): string[] {
  const named = (names: readonly string[]): NamedProfile[] =>
    [...new Set(names)]
      .filter((name) => Object.hasOwn(profiles, name))
      .map((name) => ({ name, profile: profiles[name] as PoolProfile }));
  return reviewPolicyProblems(
    pool,
    policy,
    named(roles.reviewers),
    named(roles.implementers).map((p) => p.profile),
  );
}

/**
 * What is wrong with the account pool of the global config (§7.11): an
 * order that doesn't list every account exactly once; a tier entry a
 * harness of its provider's accounts refuses; a tier no account can take;
 * a `model_family = "different"` that some review of the roles' profiles
 * can't meet ({@link reviewPolicyProblems}); and the profiles' problems ({@link profilePoolProblems}). Paths are relative to
 * the global config.
 */
export function poolProblems(config: PoolConfig): PoolProblem[] {
  const problems: PoolProblem[] = [];
  const accounts = config.accounts ?? {};
  const names = Object.keys(accounts);
  const order = config.pool?.order ?? [];
  order.forEach((name, i) => {
    if (!Object.hasOwn(accounts, name)) {
      problems.push({ path: ["pool", "order", i], message: `no account named ${name}` });
    }
  });
  const pool = accountPool(config);
  if (pool === undefined) return problems;
  const missing = names.filter((name) => !order.includes(name));
  if (missing.length > 0) {
    problems.push({
      path: config.pool === undefined ? ["pool"] : ["pool", "order"],
      message: `[pool] order lists every account once; it leaves out ${missing.join(", ")} (§7.11)`,
    });
  }

  const tiers = config.tiers ?? {};
  for (const tier of TIERS) {
    for (const [provider, entry] of Object.entries(tiers[tier] ?? {})) {
      for (const { name, account } of pool.accounts) {
        if (account.provider !== provider) continue;
        for (const p of valueProblems(
          account.harness,
          routedModel(account, entry.model),
          entry.effort,
        )) {
          problems.push({
            path: ["tiers", tier, provider, p.path],
            message: `for account ${name} (${account.harness}): ${p.message}`,
          });
        }
      }
    }
    if (!pool.accounts.some(({ account }) => takesTier(pool, account, tier))) {
      problems.push({
        path: ["tiers", tier],
        message:
          `no account can take the tier ${tier}: [tiers.${tier}] has no entry for the providers of the pool ` +
          `(${[...new Set(pool.accounts.map(({ account }) => account.provider))].join(", ")}) that their models allow (§7.11)`,
      });
    }
  }

  for (const message of rolePolicyProblems(
    pool,
    config.review?.model_family,
    config.profiles ?? {},
    config.roles ?? DEFAULT_ROLES,
  )) {
    problems.push({ path: ["review", "model_family"], message });
  }

  const builtins = new Set(config.builtins ?? []);
  for (const [name, profile] of Object.entries(config.profiles ?? {})) {
    for (const p of profilePoolProblems(pool, name, profile, { builtin: builtins.has(name) })) {
      problems.push({ path: ["agents", name, ...p.path], message: p.message });
    }
  }
  return problems;
}

/** What {@link projectPoolProblems} reads of a project's settings (§12.2). */
export interface ProjectPoolSettings {
  agents?: Record<string, PoolProfile> | undefined;
  review?: { model_family?: ModelFamilyPolicy | undefined } | undefined;
}

/** What {@link projectPoolProblems} reads besides the project's settings. */
export interface ProjectPoolContext {
  /** The global `[review]`, whose `model_family` applies when the project sets none. */
  globalReview?: { model_family?: ModelFamilyPolicy | undefined } | undefined;
  /** The global config's profiles, built-in ones included, which the project's own replace. */
  globalProfiles?: Readonly<Record<string, PoolProfile>> | undefined;
  /** The profiles the project's effective workflow runs; {@link DEFAULT_ROLES} by default. */
  roles?: WorkflowRoles | undefined;
}

/**
 * What is wrong with a project's settings in the global pool (§7.11, §12.2):
 * its own profiles' problems ({@link profilePoolProblems}), and its
 * effective `[review] model_family` (its own, else the global one) that some
 * review of its workflow's profiles (its own, else the global ones) can't
 * meet ({@link reviewPolicyProblems}). Paths are relative to `project.toml`.
 */
export function projectPoolProblems(
  pool: AccountPool,
  settings: ProjectPoolSettings,
  context: ProjectPoolContext = {},
): PoolProblem[] {
  const problems: PoolProblem[] = [];
  for (const [name, profile] of Object.entries(settings.agents ?? {})) {
    for (const p of profilePoolProblems(pool, name, profile)) {
      problems.push({ path: ["agents", name, ...p.path], message: p.message });
    }
  }
  for (const message of rolePolicyProblems(
    pool,
    settings.review?.model_family ?? context.globalReview?.model_family,
    { ...context.globalProfiles, ...settings.agents },
    context.roles ?? DEFAULT_ROLES,
  )) {
    problems.push({ path: ["review", "model_family"], message });
  }
  return problems;
}

// ── Usage limits (§7.11) ──────────────────────────────────────────────────────

/**
 * Why an account is out: a session limit (Claude Code's 5-hour window, or a
 * limit message that names no window), a weekly limit, or a rate limit (an
 * API error with status 429).
 */
export const LIMIT_REASONS = ["session", "weekly", "rate"] as const;
export const LimitReasonSchema = z.enum(LIMIT_REASONS);
export type LimitReason = z.infer<typeof LimitReasonSchema>;

/**
 * An account marked unavailable after a usage limit (§7.11), as
 * `runtime/accounts.json` keeps it: the account, until when, why, and the
 * run that saw it.
 */
export const AccountMarkRecordSchema = z.strictObject({
  account: IdSchema,
  /** ISO time from which the account is available again. */
  until: z.iso.datetime({ offset: true }),
  reason: LimitReasonSchema,
  /** The harness's own message line that showed the limit. */
  message: z.string().optional(),
  /** The run whose terminal showed it. */
  run: z.string().min(1).optional(),
  /** When the engine saw it. */
  at: z.iso.datetime({ offset: true }),
});
export type AccountMarkRecord = z.infer<typeof AccountMarkRecordSchema>;

/** `runtime/accounts.json` (§5.1): the accounts marked unavailable, one mark each. */
export const AccountsFileSchema = z.strictObject({
  marks: z.array(AccountMarkRecordSchema),
});
export type AccountsFile = z.infer<typeof AccountsFileSchema>;

/**
 * What can be told of an agent's login on a node without using it (§4.7):
 * `valid` (its access token hasn't expired), `expired`, `none` found, or
 * `unknown`: there is one, but whether it works can't be told.
 */
export const LOGIN_STATES = ["valid", "unknown", "expired", "none"] as const;
export type LoginState = (typeof LOGIN_STATES)[number];
