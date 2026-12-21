import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import {
  type Account,
  type AccountPool,
  HARNESS_EFFORTS,
  implementationFamilies,
  type ModelFamilyPolicy,
  type PoolProfile,
  poolProblems,
  type ReviewFamilies,
  reviewPolicyProblems,
  TIERS,
  type Tier,
  type Tiers,
} from "../model/index.ts";
import {
  type AccountMark,
  type RouteRequest,
  reviewFamilies,
  route,
  routedProfile,
  runTier,
  ticketTier,
  tierRaises,
} from "./router.ts";

const NOW = new Date("2026-12-18T12:00:00Z");
const LATER = "2026-12-18T15:00:00.000Z";
const EARLIER = "2026-12-18T09:00:00.000Z";

const company: Account = {
  provider: "anthropic",
  kind: "subscription",
  harness: "claude",
  env: { CLAUDE_CONFIG_DIR: "~/.claude-company" },
};
const personal: Account = {
  provider: "anthropic",
  kind: "subscription",
  harness: "claude",
  env: { CLAUDE_CONFIG_DIR: "~/.claude-personal" },
};
const openaiApi: Account = { provider: "openai", kind: "api", harness: "opencode" };

const TIERS_EXAMPLE: Tiers = {
  light: { anthropic: { model: "claude-haiku-5-5" }, openai: { model: "openai/gpt-small" } },
  standard: {
    anthropic: { model: "claude-sonnet-5-5", effort: "high" },
    openai: { model: "gpt-standard", effort: "medium" },
  },
  strong: {
    anthropic: { model: "claude-opus-5-5", effort: "high" },
    openai: { model: "openai/gpt-large", effort: "high" },
  },
};

const POOL: AccountPool = {
  accounts: [
    { name: "company", account: company },
    { name: "personal", account: personal },
    { name: "openai-api", account: openaiApi },
  ],
  tiers: TIERS_EXAMPLE,
};

const claudeNone: PoolProfile = { argv: ["claude"], sandbox: "none" };
const omacClaude: PoolProfile = { argv: ["claude"], sandbox: "omac" };

function request(overrides: Partial<RouteRequest> = {}): RouteRequest {
  return { pool: POOL, tier: "standard", profile: claudeNone, now: NOW, ...overrides };
}

describe("ticketTier", () => {
  test("comes from risk without a tier label", () => {
    expect(ticketTier({ risk: "low" })).toBe("light");
    expect(ticketTier({ risk: "med" })).toBe("standard");
    expect(ticketTier({})).toBe("standard");
    expect(ticketTier({ risk: null })).toBe("standard");
    expect(ticketTier({ risk: "high" })).toBe("strong");
  });

  test("the first tier label naming a tier wins over risk", () => {
    expect(ticketTier({ risk: "high", labels: ["tier:light", "tier:strong"] })).toBe("light");
    expect(ticketTier({ risk: "high", labels: ["tier:huge", "tier:standard"] })).toBe("standard");
  });

  test("size labels lower and raise one step, within the tiers", () => {
    expect(ticketTier({ labels: ["size:small"] })).toBe("light");
    expect(ticketTier({ labels: ["size:large"] })).toBe("strong");
    expect(ticketTier({ risk: "low", labels: ["size:small"] })).toBe("light");
    expect(ticketTier({ risk: "high", labels: ["size:large"] })).toBe("strong");
  });

  test("each rejection raises one step, up to strong", () => {
    expect(ticketTier({ risk: "low" }, 1)).toBe("standard");
    expect(ticketTier({ risk: "low" }, 2)).toBe("strong");
    expect(ticketTier({ risk: "low" }, 9)).toBe("strong");
  });

  test("is a tier, never falls with raises and never passes strong (property)", () => {
    const ticketArb = fc.record({
      risk: fc.constantFrom(undefined, null, "low", "med", "high"),
      labels: fc.array(
        fc.constantFrom(
          "tier:light",
          "tier:standard",
          "tier:strong",
          "tier:x",
          "size:small",
          "size:large",
          "bug",
        ),
        { maxLength: 5 },
      ),
    });
    fc.assert(
      fc.property(ticketArb, fc.nat(6), fc.nat(6), (ticket, a, b) => {
        const lo = ticketTier(ticket, Math.min(a, b));
        const hi = ticketTier(ticket, Math.max(a, b));
        expect(TIERS).toContain(lo);
        expect(TIERS.indexOf(hi)).toBeGreaterThanOrEqual(TIERS.indexOf(lo));
        expect(TIERS.indexOf(hi) - TIERS.indexOf(lo)).toBeLessThanOrEqual(Math.abs(a - b));
      }),
    );
  });
});

describe("runTier and tierRaises", () => {
  const ticket = { risk: "low" as const };
  test("implementation runs take the raises, review runs don't, planning runs are strong", () => {
    expect(runTier("implement", ticket, 1)).toBe("standard");
    expect(runTier("review", ticket, 1)).toBe("light");
    expect(runTier("plan", null)).toBe("strong");
  });

  test("count rejected reviews and requested changes of the ticket", () => {
    const reviews = [
      { ticket: "A-1", verdict: "reject" as const },
      { ticket: "A-1", verdict: "pass" as const },
      { ticket: "A-2", verdict: "reject" as const },
    ];
    const decisions = [
      { ticket: "A-1", decision: "changes" as const },
      { ticket: "A-1", decision: "approve" as const },
    ];
    expect(tierRaises("A-1", reviews, decisions)).toBe(2);
    expect(tierRaises("A-3", reviews, decisions)).toBe(0);
  });
});

describe("route", () => {
  test("picks the first account in pool order with the tier's model and effort", () => {
    expect(route(request())).toEqual({
      ok: true,
      account: "company",
      harness: "claude",
      family: "anthropic",
      model: "claude-sonnet-5-5",
      effort: "high",
      tier: "standard",
    });
  });

  test("skips a marked account, and takes it once its mark has passed", () => {
    const marks: AccountMark[] = [{ account: "company", until: LATER }];
    expect(route(request({ marks }))).toMatchObject({ ok: true, account: "personal" });
    const passed: AccountMark[] = [{ account: "company", until: EARLIER }];
    expect(route(request({ marks: passed }))).toMatchObject({ ok: true, account: "company" });
  });

  test("an opencode account in omac runs <provider>/<model>", () => {
    const marks: AccountMark[] = [
      { account: "company", until: LATER },
      { account: "personal", until: LATER },
    ];
    expect(route(request({ profile: omacClaude, marks }))).toEqual({
      ok: true,
      account: "openai-api",
      harness: "opencode",
      family: "openai",
      model: "openai/gpt-standard",
      effort: "medium",
      tier: "standard",
    });
  });

  test("without a sandbox, an opencode account doesn't fit, so the run waits for claude", () => {
    const marks: AccountMark[] = [
      { account: "company", until: LATER },
      { account: "personal", until: "2026-12-18T13:00:00.000Z" },
    ];
    expect(route(request({ marks }))).toMatchObject({
      ok: false,
      waiting: true,
      until: "2026-12-18T13:00:00.000Z",
    });
  });

  test("in omac, an account whose env sets more than the harness's config home doesn't fit", () => {
    const pool: AccountPool = {
      accounts: [
        {
          name: "gateway",
          account: { ...company, env: { CLAUDE_CONFIG_DIR: "~/.c", ANTHROPIC_BASE_URL: "x" } },
        },
      ],
      tiers: TIERS_EXAMPLE,
    };
    const result = route(request({ pool, profile: omacClaude }));
    expect(result).toMatchObject({ ok: false, waiting: false });
    expect(!result.ok && result.message).toContain("ANTHROPIC_BASE_URL");
    expect(route(request({ pool }))).toMatchObject({ ok: true, account: "gateway" });
  });

  test("an account's models limit what it runs", () => {
    const pool: AccountPool = {
      accounts: [
        { name: "company", account: { ...company, models: ["claude-haiku-5-5"] } },
        { name: "personal", account: personal },
      ],
      tiers: TIERS_EXAMPLE,
    };
    expect(route(request({ pool, tier: "light" }))).toMatchObject({ account: "company" });
    expect(route(request({ pool, tier: "strong" }))).toMatchObject({ account: "personal" });
  });

  test("the profile's effort is used when the tier entry gives none", () => {
    const profile = { ...claudeNone, effort: "low" };
    expect(route(request({ profile, tier: "light" }))).toMatchObject({
      model: "claude-haiku-5-5",
      effort: "low",
    });
    expect(route(request({ profile, tier: "strong" }))).toMatchObject({ effort: "high" });
  });

  test("a pinned profile takes only accounts of its harness that allow its model", () => {
    const pinned: PoolProfile = { argv: ["claude"], sandbox: "omac", model: "claude-opus-5-5" };
    const pool: AccountPool = {
      accounts: [
        { name: "openai-api", account: openaiApi },
        { name: "company", account: { ...company, models: ["claude-haiku-5-5"] } },
        { name: "personal", account: personal },
      ],
      tiers: {},
    };
    expect(route(request({ pool, profile: pinned }))).toEqual({
      ok: true,
      account: "personal",
      harness: "claude",
      family: "anthropic",
      model: "claude-opus-5-5",
      tier: "standard",
    });
  });

  test("a tier with no entry for any provider fits no account", () => {
    const pool: AccountPool = { accounts: POOL.accounts, tiers: { light: TIERS_EXAMPLE.light } };
    const result = route(request({ pool, tier: "strong" }));
    expect(result).toMatchObject({ ok: false, waiting: false });
    expect(!result.ok && result.message).toContain("[tiers.strong] has no entry for anthropic");
  });

  describe("a review with model_family = different", () => {
    const review = (families: ReviewFamilies, marks: AccountMark[] = []) =>
      request({ profile: omacClaude, modelFamily: "different", families, marks });

    test("avoids the family that wrote the code", () => {
      expect(route(review({ all: ["anthropic"], latest: "anthropic" }))).toMatchObject({
        account: "openai-api",
      });
      expect(route(review({ all: ["openai"], latest: "openai" }))).toMatchObject({
        account: "company",
      });
    });

    test("after a hand-off across providers, avoids only the latest family when none is outside both", () => {
      expect(route(review({ all: ["anthropic", "openai"], latest: "openai" }))).toMatchObject({
        account: "company",
      });
    });

    test("an account of another family that can't take the run doesn't stop the fallback", () => {
      // openai-api is outside both families, but runs no model without a
      // sandbox: only accounts that fit the run count, so the latest family
      // alone (google) is avoided and company takes the review.
      const families = { all: ["anthropic", "google"], latest: "google" };
      expect(
        route(request({ profile: claudeNone, modelFamily: "different", families })),
      ).toMatchObject({ ok: true, account: "company" });
    });

    test("a marked account of another family still counts: the review waits for it", () => {
      const marks = [{ account: "openai-api", until: LATER }];
      expect(
        route(review({ all: ["anthropic", "google"], latest: "google" }, marks)),
      ).toMatchObject({ ok: false, waiting: true, until: LATER });
    });

    test("any account fits when the families are unknown", () => {
      expect(route(review({ all: [], latest: undefined }))).toMatchObject({ account: "company" });
    });

    test("waits for an account of another family rather than taking the same family", () => {
      const marks = [{ account: "openai-api", until: LATER }];
      expect(route(review({ all: ["anthropic"], latest: "anthropic" }, marks))).toMatchObject({
        ok: false,
        waiting: true,
        until: LATER,
      });
    });

    test("no route when every account that fits is of the latest family, and validation says so", () => {
      // The review's case with §12.1's example pool: the built-in reviewer
      // (sandbox = "none") fits only the claude accounts, and so does the
      // built-in implementer, so the code is always anthropic's.
      const families = { all: ["anthropic"], latest: "anthropic" };
      const result = route(request({ profile: claudeNone, modelFamily: "different", families }));
      expect(result).toMatchObject({ ok: false, waiting: false });
      expect(!result.ok && result.message).toContain(
        "every account that fits is of the family anthropic",
      );
      expect(implementationFamilies(POOL, [claudeNone])).toEqual(["anthropic"]);
      expect(
        reviewPolicyProblems(
          POOL,
          "different",
          [{ name: "reviewer", profile: claudeNone }],
          [claudeNone],
        ),
      ).toEqual([expect.stringContaining("after an implementation on anthropic")]);
      // A reviewer in omac fits openai-api too: no problem, and a route.
      expect(
        reviewPolicyProblems(
          POOL,
          "different",
          [{ name: "reviewer", profile: omacClaude }],
          [claudeNone],
        ),
      ).toEqual([]);
      expect(route(review(families))).toMatchObject({ ok: true, account: "openai-api" });
    });

    test("is ignored with model_family = any", () => {
      expect(
        route({ ...review({ all: ["anthropic"], latest: "anthropic" }), modelFamily: "any" }),
      ).toMatchObject({ account: "company" });
    });
  });
});

describe("reviewFamilies", () => {
  const run = (
    account: string | undefined,
    started_at: string,
    kind: "implement" | "review" = "implement",
  ) => ({ kind, ticket: "A-1", started_at, ...(account ? { account } : {}) });

  test("collects the families since the latest submitted review", () => {
    const runs = [
      run("openai-api", "2026-12-18T08:00:00Z"),
      run("company", "2026-12-18T10:00:00Z"),
      run("openai-api", "2026-12-18T11:00:00Z"),
      run("company", "2026-12-18T11:30:00Z", "review"),
    ];
    const reviews = [{ ticket: "A-1", round: 1, submitted: "2026-12-18T09:00:00Z" }];
    expect(reviewFamilies("A-1", runs, reviews, POOL)).toEqual({
      all: ["anthropic", "openai"],
      latest: "openai",
    });
    expect(reviewFamilies("A-1", runs, [], POOL).all).toEqual(["anthropic", "openai"]);
  });

  test("a run without an account, or with one no longer in the pool, adds no family", () => {
    const runs = [run(undefined, "2026-12-18T08:00:00Z"), run("gone", "2026-12-18T09:00:00Z")];
    expect(reviewFamilies("A-1", runs, [], POOL)).toEqual({ all: [], latest: undefined });
  });
});

describe("routedProfile", () => {
  test("keeps argv for the same harness and sets the model and effort", () => {
    const profile: { argv: string[]; model?: string; effort?: string; task: string } = {
      argv: ["claude", "--verbose"],
      effort: "low",
      task: "argv",
    };
    expect(routedProfile(profile, { harness: "claude", model: "m" })).toEqual({
      argv: ["claude", "--verbose"],
      model: "m",
      task: "argv",
    });
    expect(routedProfile(profile, { harness: "claude", model: "m", effort: "high" })).toEqual({
      argv: ["claude", "--verbose"],
      model: "m",
      effort: "high",
      task: "argv",
    });
  });

  test("runs the account's harness alone for another harness", () => {
    expect(
      routedProfile({ argv: ["claude", "--verbose"] }, { harness: "opencode", model: "a/b" }).argv,
    ).toEqual(["opencode"]);
  });
});

// ── Property tests: the router against the rules of §7.11 ─────────────────────

const PROVIDERS = ["anthropic", "openai", "google"] as const;
const MODELS = ["m1", "m2", "openai/m3"] as const;

const accountArb: fc.Arbitrary<Account> = fc
  .record({
    provider: fc.constantFrom(...PROVIDERS),
    kind: fc.constantFrom("subscription" as const, "api" as const),
    harness: fc.constantFrom("claude" as const, "opencode" as const),
    family: fc.option(fc.constantFrom("fam-a", "fam-b"), { nil: undefined }),
    models: fc.option(fc.subarray([...MODELS], { minLength: 1 }), { nil: undefined }),
    env: fc.option(
      fc.constantFrom(
        { CLAUDE_CONFIG_DIR: "~/.c" },
        { CLAUDE_CONFIG_DIR: "~/.c", ANTHROPIC_BASE_URL: "u" },
        { XDG_CONFIG_HOME: "~/.x" },
      ),
      { nil: undefined },
    ),
  })
  .map((a) => {
    const account: Account = { provider: a.provider, kind: a.kind, harness: a.harness };
    if (a.family !== undefined) account.family = a.family;
    if (a.models !== undefined) account.models = a.models;
    if (a.env !== undefined) account.env = a.env;
    return account;
  });

const entryArb = fc.record(
  {
    model: fc.constantFrom(...MODELS),
    effort: fc.constantFrom("low", "high", "minimal"),
  },
  { requiredKeys: ["model"] },
);

const tiersArb: fc.Arbitrary<Tiers> = fc.record(
  {
    light: fc.dictionary(fc.constantFrom(...PROVIDERS), entryArb),
    standard: fc.dictionary(fc.constantFrom(...PROVIDERS), entryArb),
    strong: fc.dictionary(fc.constantFrom(...PROVIDERS), entryArb),
  },
  { requiredKeys: [] },
);

const poolArb: fc.Arbitrary<AccountPool> = fc
  .tuple(fc.array(accountArb, { maxLength: 5 }), tiersArb)
  .map(([accounts, tiers]) => ({
    accounts: accounts.map((account, i) => ({ name: `a${i}`, account })),
    tiers,
  }));

const profileArb: fc.Arbitrary<PoolProfile> = fc.record(
  {
    argv: fc.constantFrom(["claude"], ["opencode"], ["claude", "--verbose"]),
    sandbox: fc.constantFrom("none" as const, "omac" as const),
    model: fc.constantFrom("m1", "openai/m3"),
    effort: fc.constantFrom("low", "minimal"),
  },
  { requiredKeys: ["argv", "sandbox"] },
);

const marksArb = fc.array(
  fc.record({
    account: fc.constantFrom("a0", "a1", "a2", "a3", "a4"),
    until: fc.constantFrom(EARLIER, LATER, "2026-12-18T13:00:00.000Z", NOW.toISOString()),
  }),
  { maxLength: 6 },
);

const familiesArb: fc.Arbitrary<ReviewFamilies | undefined> = fc.option(
  fc.record({
    all: fc.subarray(["anthropic", "openai", "google", "fam-a", "fam-b"]),
    latest: fc.option(fc.constantFrom("anthropic", "openai", "fam-a"), { nil: undefined }),
  }),
  { nil: undefined },
);

const requestArb: fc.Arbitrary<RouteRequest> = fc
  .record({
    pool: poolArb,
    tier: fc.constantFrom(...TIERS),
    profile: profileArb,
    marks: marksArb,
    modelFamily: fc.constantFrom("any" as const, "different" as const, undefined),
    families: familiesArb,
  })
  .map((r) => ({ ...r, now: NOW }));

/** What §7.11 says an account runs for a request, written out plainly; `undefined` if it can't. */
function expectedChoice(
  account: Account,
  request: RouteRequest,
): { model: string; effort: string | undefined } | undefined {
  const { profile, tier } = request;
  // Fits the sandbox.
  if (profile.sandbox === "omac") {
    const allowed = account.harness === "claude" ? ["CLAUDE_CONFIG_DIR"] : [];
    if (Object.keys(account.env ?? {}).some((k) => !allowed.includes(k))) return undefined;
  } else if (account.harness !== "claude") {
    return undefined;
  }
  let model: string;
  let effort: string | undefined;
  if (profile.model !== undefined) {
    if (profile.argv[0] !== account.harness) return undefined;
    if (account.models && !account.models.includes(profile.model)) return undefined;
    model = profile.model;
    effort = profile.effort;
  } else {
    const entry = request.pool.tiers[tier as Tier]?.[account.provider];
    if (!entry) return undefined;
    if (account.models && !account.models.includes(entry.model)) return undefined;
    model =
      account.harness === "opencode" && !entry.model.includes("/")
        ? `${account.provider}/${entry.model}`
        : entry.model;
    effort = entry.effort ?? profile.effort;
  }
  // The harness must take the values.
  if (effort !== undefined && !HARNESS_EFFORTS[account.harness].includes(effort)) return undefined;
  if (account.harness === "opencode" && !model.includes("/")) return undefined;
  return { model, effort };
}

function familyOf(account: Account): string {
  return account.family ?? account.provider;
}

/**
 * The accounts §7.11 lets the request use, in pool order, before marks,
 * following its text: an account "could take the run" when it fits its tier
 * (or pinned model), its `models` and its sandbox, whatever its marks.
 */
function eligible(request: RouteRequest): { name: string; account: Account }[] {
  const couldTake = request.pool.accounts.filter(({ account }) => expectedChoice(account, request));
  const families = request.families;
  // "any" (the default), or not a review: no family is avoided.
  if (request.modelFamily !== "different" || !families) return couldTake;
  // "When no account that could take the run lies outside all of them, only
  // the latest implementation run's family is avoided; when that family is
  // unknown too, or there is no implementation run, any account fits."
  const liesOutsideAll = couldTake.some(({ account }) => !families.all.includes(familyOf(account)));
  let avoided: readonly string[];
  if (liesOutsideAll) avoided = families.all;
  else if (families.latest !== undefined) avoided = [families.latest];
  else avoided = [];
  return couldTake.filter(({ account }) => !avoided.includes(familyOf(account)));
}

function available(name: string, marks: readonly AccountMark[]): boolean {
  return !marks.some((m) => m.account === name && Date.parse(m.until) > NOW.getTime());
}

describe("route (property)", () => {
  test("picks the first eligible available account, with its model and effort", () => {
    fc.assert(
      fc.property(requestArb, (request) => {
        const result = route(request);
        const marks = request.marks ?? [];
        const candidates = eligible(request);
        const first = candidates.find(({ name }) => available(name, marks));
        if (first) {
          const choice = expectedChoice(first.account, request);
          expect(result).toEqual({
            ok: true,
            account: first.name,
            harness: first.account.harness,
            family: familyOf(first.account),
            model: choice?.model as string,
            ...(choice?.effort !== undefined ? { effort: choice.effort } : {}),
            tier: request.tier,
          });
        } else if (candidates.length > 0) {
          const until = candidates
            .map(({ name }) =>
              Math.max(
                ...marks
                  .filter((m) => m.account === name && Date.parse(m.until) > NOW.getTime())
                  .map((m) => Date.parse(m.until)),
              ),
            )
            .reduce((a, b) => Math.min(a, b));
          expect(result).toMatchObject({ ok: false, waiting: true });
          expect(!result.ok && result.waiting && Date.parse(result.until)).toBe(until);
        } else {
          expect(result).toMatchObject({ ok: false, waiting: false });
        }
      }),
      { numRuns: 2000 },
    );
  });

  test("never picks a marked account, nor one of an avoided family while another fits", () => {
    fc.assert(
      fc.property(requestArb, (request) => {
        const result = route(request);
        if (!result.ok) return;
        expect(available(result.account, request.marks ?? [])).toBe(true);
        const families = request.families;
        if (request.modelFamily === "different" && families && families.all.length > 0) {
          const fitOutside = request.pool.accounts.some(
            ({ account }) =>
              expectedChoice(account, request) && !families.all.includes(familyOf(account)),
          );
          if (fitOutside) expect(families.all).not.toContain(result.family);
        }
      }),
      { numRuns: 1000 },
    );
  });
});

// ── Property: a config that passes validation can route every review ─────────

/** The global config's pool settings for `pool`, as validation reads them. */
function poolConfig(
  pool: AccountPool,
  profiles: { implementer: PoolProfile; reviewer: PoolProfile },
  policy: ModelFamilyPolicy | undefined,
) {
  return {
    accounts: Object.fromEntries(pool.accounts.map(({ name, account }) => [name, account])),
    pool: { order: pool.accounts.map(({ name }) => name) },
    tiers: pool.tiers,
    review: { model_family: policy },
    profiles,
  };
}

/** Tiers with an entry for every provider, so that more generated configs are valid. */
const fullTiersArb: fc.Arbitrary<Tiers> = fc
  .tuple(...TIERS.map(() => fc.tuple(...PROVIDERS.map(() => entryArb))))
  .map((tiers) =>
    Object.fromEntries(
      TIERS.map((tier, t) => [
        tier,
        Object.fromEntries(PROVIDERS.map((provider, p) => [provider, tiers[t]?.[p]])),
      ]),
    ),
  );

/** Accounts that fit more profiles: an env only of the config home, models mostly open. */
const plainAccountArb: fc.Arbitrary<Account> = fc
  .record({
    provider: fc.constantFrom(...PROVIDERS),
    harness: fc.constantFrom("claude" as const, "opencode" as const),
    family: fc.option(fc.constantFrom("fam-a"), { nil: undefined, freq: 4 }),
    home: fc.boolean(),
  })
  .map(({ provider, harness, family, home }) => {
    const account: Account = { provider, kind: "api", harness };
    if (family !== undefined) account.family = family;
    if (home && harness === "claude") account.env = { CLAUDE_CONFIG_DIR: "~/.c" };
    return account;
  });

/** Profiles valid for every harness: routed, or pinned to a model with a provider. */
const plainProfileArb: fc.Arbitrary<PoolProfile> = fc.record(
  {
    argv: fc.constantFrom(["claude"], ["opencode"]),
    sandbox: fc.constantFrom("none" as const, "omac" as const),
    model: fc.constantFrom("openai/m3"),
    effort: fc.constantFrom("low", "high"),
  },
  { requiredKeys: ["argv", "sandbox"] },
);

const validEntryArb = fc.record(
  { model: fc.constantFrom("openai/m3"), effort: fc.constantFrom("low", "high") },
  { requiredKeys: ["model"] },
);

/** Tiers with an entry every harness takes for every provider. */
const validTiersArb: fc.Arbitrary<Tiers> = fc
  .tuple(...TIERS.map(() => fc.tuple(...PROVIDERS.map(() => validEntryArb))))
  .map((tiers) =>
    Object.fromEntries(
      TIERS.map((tier, t) => [
        tier,
        Object.fromEntries(PROVIDERS.map((provider, p) => [provider, tiers[t]?.[p]])),
      ]),
    ),
  );

const validatedArb = fc.record({
  accounts: fc.oneof(
    { arbitrary: fc.array(plainAccountArb, { minLength: 1, maxLength: 4 }), weight: 3 },
    { arbitrary: fc.array(accountArb, { minLength: 1, maxLength: 4 }), weight: 1 },
  ),
  tiers: fc.oneof(
    { arbitrary: validTiersArb, weight: 3 },
    { arbitrary: fullTiersArb, weight: 1 },
    { arbitrary: tiersArb, weight: 1 },
  ),
  implementer: fc.oneof(
    { arbitrary: plainProfileArb, weight: 3 },
    { arbitrary: profileArb, weight: 1 },
  ),
  reviewer: fc.oneof(
    { arbitrary: plainProfileArb, weight: 3 },
    { arbitrary: profileArb, weight: 1 },
  ),
  policy: fc.constantFrom<ModelFamilyPolicy | undefined>(
    "different",
    "different",
    "any",
    undefined,
  ),
  // The implementation runs of a ticket: each one's tier and marks.
  implementations: fc.array(fc.record({ tier: fc.constantFrom(...TIERS), marks: marksArb }), {
    maxLength: 4,
  }),
  submittedAfter: fc.nat(4),
  reviewTier: fc.constantFrom(...TIERS),
  reviewMarks: marksArb,
});

describe("validation and the router (property)", () => {
  test("a config that passes validation routes every review its implementations lead to", () => {
    let valid = 0;
    let different = 0;
    fc.assert(
      fc.property(validatedArb, (c) => {
        const pool: AccountPool = {
          accounts: c.accounts.map((account, i) => ({ name: `a${i}`, account })),
          tiers: c.tiers,
        };
        const profiles = { implementer: c.implementer, reviewer: c.reviewer };
        if (poolProblems(poolConfig(pool, profiles, c.policy)).length > 0) return;
        valid++;
        if (c.policy === "different") different++;
        // Route the implementation runs as the dispatcher would, each with its
        // own tier and marks; the review avoids the families of those since
        // the latest submitted review.
        const written = c.implementations
          .map(({ tier, marks }) => route({ pool, tier, profile: c.implementer, marks, now: NOW }))
          .flatMap((r) => (r.ok ? [r.family] : []));
        const since = written.slice(Math.min(c.submittedAfter, written.length));
        const families: ReviewFamilies = {
          all: [...new Set(since)].sort(),
          latest: written.at(-1),
        };
        const review = {
          pool,
          tier: c.reviewTier,
          profile: c.reviewer,
          now: NOW,
          modelFamily: c.policy,
          families,
        };
        // No account could ever take it: never, for a valid config.
        expect(route(review)).toMatchObject({ ok: true });
        expect(route({ ...review, marks: c.reviewMarks })).not.toMatchObject({
          ok: false,
          waiting: false,
        });
      }),
      { numRuns: 4000 },
    );
    // The property says something: enough generated configs are valid. Over
    // 300 seeds, valid averaged 526 (fewest 451) and different 116 (fewest
    // 80), so the bounds sit well below what any seed gives: 100 for
    // different failed about one run in thirty.
    expect(valid).toBeGreaterThan(350);
    expect(different).toBeGreaterThan(50);
  });
});
