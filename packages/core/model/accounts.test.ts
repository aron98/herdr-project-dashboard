import { describe, expect, test } from "bun:test";
import {
  AccountSchema,
  accountPool,
  envNameProblem,
  profilePoolProblems,
  projectPoolProblems,
  routedModel,
  sandboxMisfit,
} from "./accounts.ts";
import { GlobalConfigSchema, poolProfiles } from "./config.ts";

/** The account pool of §12.1's example. */
const poolExample = {
  accounts: {
    company: {
      provider: "anthropic",
      kind: "subscription",
      harness: "claude",
      limits: ["5h", "7d"],
      use_extra_usage: false,
      env: { CLAUDE_CONFIG_DIR: "~/.claude-company" },
    },
    personal: {
      provider: "anthropic",
      kind: "subscription",
      harness: "claude",
      limits: ["5h", "7d"],
      env: { CLAUDE_CONFIG_DIR: "~/.claude-personal" },
    },
    "openai-api": { provider: "openai", kind: "api", harness: "opencode" },
  },
  pool: { order: ["company", "personal", "openai-api"] },
  tiers: {
    light: {
      anthropic: { model: "claude-haiku-5-5" },
      openai: { model: "openai/gpt-small" },
    },
    standard: {
      anthropic: { model: "claude-sonnet-5-5", effort: "high" },
      openai: { model: "openai/gpt-standard", effort: "medium" },
    },
    strong: {
      anthropic: { model: "claude-opus-5-5", effort: "high" },
      openai: { model: "openai/gpt-large", effort: "high" },
    },
  },
};

function problems(config: unknown): { path: string; message: string }[] {
  const parsed = GlobalConfigSchema.safeParse(config);
  if (parsed.success) return [];
  return parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

describe("the account pool in the global config", () => {
  test("§12.1's example is valid", () => {
    expect(problems(poolExample)).toEqual([]);
    // With a reviewer every family's accounts fit, a review always has one of another family.
    const reviewer = { argv: ["claude"], sandbox: "omac" };
    expect(
      problems({ ...poolExample, agents: { reviewer }, review: { model_family: "different" } }),
    ).toEqual([]);
  });

  test('model_family = "different" a review profile can\'t meet is a configuration error', () => {
    // The review's case (§7.11): the built-in implementer and reviewer
    // (sandbox = "none") fit only the claude accounts, so after an
    // implementation on anthropic no account that fits the reviewer is of
    // another family, and the review would never start.
    const config = { ...poolExample, review: { model_family: "different" } };
    expect(problems(config)).toEqual([
      {
        path: "review.model_family",
        message: expect.stringContaining(
          'model_family = "different" can\'t be met for reviews with profile reviewer: ' +
            "after an implementation on anthropic, every account that fits it at the tiers light, standard, strong " +
            "(company, personal) is of that family",
        ),
      },
    ]);
    const parsed = GlobalConfigSchema.safeParse(config);
    expect(parsed.success).toBe(false);
  });

  test("the review policy is checked against the profiles that implement, not every profile", () => {
    // An implementer only openai accounts fit and a reviewer only anthropic ones fit.
    const agents = {
      // Pinned to an openai model: only openai-api takes it.
      implementer: { argv: ["opencode"], sandbox: "omac", model: "openai/gpt-large" },
      reviewer: { argv: ["claude"], sandbox: "none" },
    };
    expect(problems({ ...poolExample, agents, review: { model_family: "different" } })).toEqual([]);
    // The reviewer may be any profile a workflow names; a pinned one is checked once.
    const pinned = { ...agents, reviewer: { argv: ["claude"], model: "claude-opus-5-5" } };
    expect(
      problems({ ...poolExample, agents: pinned, review: { model_family: "different" } }),
    ).toEqual([]);
    const both = { ...pinned, implementer: { argv: ["claude"], sandbox: "omac" } };
    expect(
      problems({ ...poolExample, agents: both, review: { model_family: "different" } }),
    ).toEqual([
      {
        path: "review.model_family",
        message: expect.stringContaining(
          "after an implementation on anthropic, every account that fits it (company, personal)",
        ),
      },
    ]);
  });

  test("a config without accounts has no pool", () => {
    expect(accountPool({})).toBeUndefined();
    const parsed = GlobalConfigSchema.parse(poolExample);
    expect(accountPool(parsed)?.accounts.map((a) => a.name)).toEqual([
      "company",
      "personal",
      "openai-api",
    ]);
  });

  test("[pool] order lists every account exactly once, and nothing else", () => {
    expect(problems({ ...poolExample, pool: { order: ["company", "personal"] } })).toEqual([
      {
        path: "pool.order",
        message: expect.stringContaining("it leaves out openai-api"),
      },
    ]);
    expect(problems({ ...poolExample, pool: undefined })[0]?.path).toBe("pool");
    expect(
      problems({
        ...poolExample,
        pool: { order: ["company", "personal", "openai-api", "company"] },
      })[0]?.path,
    ).toBe("pool.order.3");
    expect(
      problems({ ...poolExample, pool: { order: [...poolExample.pool.order, "ghost"] } }),
    ).toEqual([{ path: "pool.order.3", message: "no account named ghost" }]);
  });

  test("an account's env can't name a secret or a variable the engine sets", () => {
    for (const name of ["ANTHROPIC_API_KEY", "GH_TOKEN", "X_SECRET", "DB_PASSWORD"]) {
      expect(envNameProblem(name)).toContain("looks like a secret");
    }
    for (const name of ["BOARD_URL", "GIT_AUTHOR_NAME", "GIT_COMMITTER_EMAIL", "board_x"]) {
      expect(envNameProblem(name)).toContain("the engine sets itself");
    }
    expect(envNameProblem("1X")).toContain("isn't a variable name");
    expect(envNameProblem("CLAUDE_CONFIG_DIR")).toBeUndefined();
    const parsed = AccountSchema.safeParse({
      provider: "anthropic",
      kind: "api",
      harness: "claude",
      env: { ANTHROPIC_API_KEY: "sk-…" },
    });
    expect(parsed.success).toBe(false);
  });

  test("use_extra_usage is for subscriptions only", () => {
    const parsed = AccountSchema.safeParse({
      provider: "openai",
      kind: "api",
      harness: "opencode",
      use_extra_usage: true,
    });
    expect(parsed.success).toBe(false);
  });

  test("a tier entry is checked for the harness of every account of its provider", () => {
    const tiers = {
      ...poolExample.tiers,
      light: {
        ...poolExample.tiers.light,
        anthropic: { model: "claude-haiku-5-5", effort: "minimal" },
      },
    };
    expect(problems({ ...poolExample, tiers })).toContainEqual({
      path: "tiers.light.anthropic.effort",
      message: expect.stringContaining("for account company (claude)"),
    });
  });

  test("an opencode account's provider goes in front of a model without one", () => {
    expect(routedModel({ harness: "opencode", provider: "anthropic" }, "claude-sonnet-5-5")).toBe(
      "anthropic/claude-sonnet-5-5",
    );
    expect(routedModel({ harness: "opencode", provider: "openai" }, "openai/gpt")).toBe(
      "openai/gpt",
    );
    expect(routedModel({ harness: "claude", provider: "anthropic" }, "claude-sonnet-5-5")).toBe(
      "claude-sonnet-5-5",
    );
  });

  test("a tier no account can take is a configuration error", () => {
    const { strong: _, ...tiers } = poolExample.tiers;
    expect(problems({ ...poolExample, tiers })).toContainEqual({
      path: "tiers.strong",
      message: expect.stringContaining("no account can take the tier strong"),
    });
  });

  test('model_family = "different" with accounts of one family is a configuration error', () => {
    const accounts = { company: poolExample.accounts.company };
    expect(
      problems({
        ...poolExample,
        accounts,
        pool: { order: ["company"] },
        review: { model_family: "different" },
      }),
    ).toContainEqual({
      path: "review.model_family",
      message: expect.stringContaining("after an implementation on anthropic"),
    });
  });

  test("a routed profile can't put --model or --effort in argv", () => {
    const agents = { implementer: { argv: ["claude", "--model", "x"] } };
    expect(problems({ ...poolExample, agents })).toContainEqual({
      path: "agents.implementer.argv",
      message: expect.stringContaining("the router sets --model"),
    });
    // Without a pool, the profile's own flags are its business.
    expect(problems({ agents })).toEqual([]);
  });

  test("a routed profile's effort is checked for every account it could be routed to", () => {
    const agents = { coder: { argv: ["opencode"], sandbox: "omac", effort: "minimal" } };
    expect(problems({ ...poolExample, agents })).toContainEqual({
      path: "agents.coder.effort",
      message: expect.stringContaining("account company, whose harness claude"),
    });
  });

  test("a profile no account fits is a configuration error, naming each account's reason", () => {
    const accounts = { "openai-api": poolExample.accounts["openai-api"] };
    const result = problems({ ...poolExample, accounts, pool: { order: ["openai-api"] } });
    // The built-in profiles run Claude Code without a sandbox.
    expect(result).toContainEqual({
      path: "agents.implementer",
      message: expect.stringContaining("openai-api: its harness is opencode"),
    });
  });

  test("a built-in profile no account fits says to redefine it", () => {
    const accounts = { "openai-api": poolExample.accounts["openai-api"] };
    const config = { ...poolExample, accounts, pool: { order: ["openai-api"] } };
    for (const name of ["implementer", "reviewer", "planner", "chat"]) {
      expect(problems(config)).toContainEqual({
        path: `agents.${name}`,
        message: expect.stringContaining(`${name} is a built-in profile`),
      });
      expect(problems(config)).toContainEqual({
        path: `agents.${name}`,
        message: expect.stringContaining(`redefine [agents.${name}]`),
      });
    }
    // Redefined to fit, the built-ins are fine; a profile of the config's own
    // isn't told it is built-in.
    const omac = { argv: ["opencode"], sandbox: "omac" };
    const agents = {
      implementer: omac,
      reviewer: omac,
      planner: omac,
      chat: omac,
      coder: { argv: ["claude"] },
    };
    const result = problems({ ...config, agents });
    expect(result.map((p) => p.path)).toEqual(["agents.coder"]);
    expect(result[0]?.message).not.toContain("built-in");
  });

  test("a routed profile needs an account that fits it for every tier", () => {
    // Only openai-api takes strong; it doesn't fit the built-ins (no sandbox).
    const tiers = {
      ...poolExample.tiers,
      strong: { openai: poolExample.tiers.strong.openai },
    };
    expect(problems({ ...poolExample, tiers })).toContainEqual({
      path: "agents.implementer",
      message: expect.stringContaining(
        "no account that fits profile implementer can take the tier strong",
      ),
    });
    // A pinned profile isn't routed by tier.
    const agents = {
      implementer: { argv: ["claude"], model: "claude-opus-5-5" },
      reviewer: { argv: ["claude"], model: "claude-opus-5-5" },
      planner: { argv: ["claude"], model: "claude-opus-5-5" },
      chat: { argv: ["claude"], model: "claude-opus-5-5" },
    };
    expect(problems({ ...poolExample, tiers, agents })).toEqual([]);
  });
});

describe("sandboxMisfit and profilePoolProblems", () => {
  test("in omac, only the harness's config-home variable reaches it", () => {
    expect(sandboxMisfit({ harness: "claude", env: { CLAUDE_CONFIG_DIR: "~/.c" } }, "omac")).toBe(
      undefined,
    );
    expect(
      sandboxMisfit({ harness: "opencode", env: { XDG_CONFIG_HOME: "~/.x" } }, "omac"),
    ).toContain("no variable reaches opencode");
    expect(sandboxMisfit({ harness: "opencode" }, "omac")).toBeUndefined();
  });

  test("without a sandbox, only claude accounts fit", () => {
    expect(sandboxMisfit({ harness: "claude", env: { ANY: "x" } }, "none")).toBeUndefined();
    expect(sandboxMisfit({ harness: "opencode" }, "none")).toContain("only in omac");
  });

  test("a pinned profile fits accounts of its harness that allow its model", () => {
    const parsed = GlobalConfigSchema.parse(poolExample);
    const pool = accountPool(parsed);
    if (!pool) throw new Error("no pool");
    expect(
      profilePoolProblems(pool, "pinned", { argv: ["opencode"], sandbox: "omac", model: "a/b" }),
    ).toEqual([]);
    expect(
      profilePoolProblems(pool, "pinned", { argv: ["codex"], sandbox: "none", model: "a" })[0]
        ?.message,
    ).toContain("no account of the pool fits profile pinned");
  });
});

describe("projectPoolProblems", () => {
  const pool = accountPool(
    GlobalConfigSchema.parse({
      ...poolExample,
      accounts: { company: poolExample.accounts.company },
      pool: { order: ["company"] },
    }),
  );
  if (!pool) throw new Error("no pool");

  const globalProfiles = poolProfiles(undefined);

  test('a project\'s own model_family = "different" with accounts of one family', () => {
    expect(
      projectPoolProblems(pool, { review: { model_family: "different" } }, { globalProfiles }),
    ).toEqual([
      {
        path: ["review", "model_family"],
        message: expect.stringContaining("after an implementation on anthropic"),
      },
    ]);
    expect(
      projectPoolProblems(pool, { review: { model_family: "any" } }, { globalProfiles }),
    ).toEqual([]);
  });

  test("the effective policy: the project's own, else the global one", () => {
    const globalReview = { model_family: "different" as const };
    expect(projectPoolProblems(pool, {}, { globalReview, globalProfiles })).toHaveLength(1);
    expect(
      projectPoolProblems(
        pool,
        { review: { model_family: "any" } },
        { globalReview, globalProfiles },
      ),
    ).toEqual([]);
  });

  test("the review policy is checked for the profiles the project's workflow runs", () => {
    const example = accountPool(GlobalConfigSchema.parse(poolExample));
    if (!example) throw new Error("no pool");
    const settings = {
      review: { model_family: "different" as const },
      agents: { "omac-review": { argv: ["claude"], sandbox: "omac" as const } },
    };
    // The default roles: the built-in reviewer fits only anthropic accounts.
    expect(projectPoolProblems(example, settings, { globalProfiles })).toHaveLength(1);
    // A workflow whose reviews run with omac-review, which openai-api fits too.
    const roles = { implementers: ["implementer"], reviewers: ["omac-review"] };
    expect(projectPoolProblems(example, settings, { globalProfiles, roles })).toEqual([]);
    // A project's own reviewer replaces the global one.
    const own = { ...settings, agents: { reviewer: settings.agents["omac-review"] } };
    expect(projectPoolProblems(example, own, { globalProfiles })).toEqual([]);
  });

  test("the project's own profiles, with paths into project.toml", () => {
    expect(
      projectPoolProblems(pool, {
        agents: { coder: { argv: ["opencode"], sandbox: "omac", model: "openai/x" } },
      }),
    ).toEqual([
      {
        path: ["agents", "coder"],
        message: expect.stringContaining("no account of the pool fits"),
      },
    ]);
  });
});
