import { describe, expect, test } from "bun:test";
import {
  AgentProfileSchema,
  effectiveTaskDelivery,
  GlobalConfigSchema,
  ProjectConfigSchema,
  ProjectSchema,
} from "./config.ts";

/** The example of §12.1. */
const globalExample = {
  data_dir: "~/.local/share/herdr-board",
  bind: "127.0.0.1:7317",
  tls_cert: "",
  tls_key: "",
  default_node: "self",
  max_agents: 3,
  max_reviewers: 2,
  commit_interval: "30s",
  worktree_root: "~/.herdr-board/worktrees",
  stop_grace: "2m",
  due_warning: "2d",
  max_discovered_per_run: 5,
  review: { human: "risk", max_rounds: 3 },
  agents: {
    implementer: {
      argv: ["claude", "--model", "claude-opus-5-5"],
      task: "argv",
      sandbox: "none",
      prompt: "builtin:implement",
    },
    reviewer: {
      argv: ["claude", "--model", "claude-sonnet-5-5"],
      task: "argv",
      sandbox: "none",
      prompt: "builtin:review",
    },
    planner: {
      argv: ["claude", "--model", "claude-opus-5-5"],
      task: "argv",
      sandbox: "none",
      prompt: "builtin:plan",
    },
  },
  nodes: {
    self: { roles: ["control", "worker"] },
    "gpu-box": { roles: ["worker"], runtime: "gpu-box", max_agents: 4 },
  },
  inbox: { weights: { agent_blocked: 100 } },
};

/** The example of §12.2. */
const projectExample = {
  name: "Herdr dashboard",
  key_prefix: "DASH",
  repo: "git@github.com:aron98/herdr-project-dashboard.git",
  base_branch: "main",
  default_node: "gpu-box",
  max_agents: 2,
  keep_worktrees: "7d",
  due_warning: "5d",
  nodes: {
    "gpu-box": { clone: "~/src/herdr-project-dashboard" },
    self: { clone: "~/Projects/herdr-project-dashboard" },
  },
  review: { human: "always" },
  integrate: { mode: "merge" },
  agents: { reviewer: { argv: ["opencode", "--model", "…"], sandbox: "omac" } },
};

function messages(
  schema: { safeParse(v: unknown): { success: boolean; error?: unknown } },
  value: unknown,
) {
  const result = schema.safeParse(value);
  if (result.success) return [];
  return (result.error as { issues: { message: string }[] }).issues.map((i) => i.message);
}

describe("global config", () => {
  test("accepts the spec's example and an empty file", () => {
    expect(messages(GlobalConfigSchema, globalExample)).toEqual([]);
    expect(messages(GlobalConfigSchema, {})).toEqual([]);
  });

  test.each([
    ["an unknown key", { max_agent: 3 }],
    ["a bad bind address", { bind: "localhost" }],
    ["a bad duration", { commit_interval: "30" }],
    ["a bad stop_grace", { stop_grace: "2 minutes" }],
    ["a bad due_warning", { due_warning: "-2d" }],
    ["a negative max_discovered_per_run", { max_discovered_per_run: -1 }],
    ["a fractional max_discovered_per_run", { max_discovered_per_run: 1.5 }],
    ["zero agents", { max_agents: 0 }],
    ["an unknown review policy", { review: { human: "sometimes" } }],
    ["an unknown inbox kind", { inbox: { weights: { urgent: 1 } } }],
    ["an unknown node role", { nodes: { self: { roles: ["control", "relay"] } } }],
    ["a node without roles", { nodes: { self: { roles: [] } } }],
    ["a duplicate role", { nodes: { self: { roles: ["control", "control"] } } }],
    ["a bad profile name", { agents: { Reviewer: { argv: ["x"] } } }],
  ])("rejects %s", (_, value) => {
    expect(GlobalConfigSchema.safeParse(value).success).toBe(false);
  });

  test("needs exactly one control node", () => {
    expect(messages(GlobalConfigSchema, { nodes: { a: { roles: ["worker"] } } })).toContain(
      "exactly one node has the control role, found 0",
    );
    expect(
      messages(GlobalConfigSchema, {
        nodes: { a: { roles: ["control", "worker"] }, b: { roles: ["control"] } },
      }),
    ).toContain("exactly one node has the control role, found 2");
  });

  test("the default node exists and is a worker", () => {
    const nodes = { homelab: { roles: ["control"] }, "gpu-box": { roles: ["worker"] } };
    expect(messages(GlobalConfigSchema, { nodes, default_node: "gpu-box" })).toEqual([]);
    expect(messages(GlobalConfigSchema, { nodes, default_node: "build-vm" })).toEqual([
      "unknown node build-vm",
    ]);
    expect(messages(GlobalConfigSchema, { nodes, default_node: "homelab" })).toEqual([
      "default node homelab must have the worker role",
    ]);
    // `self` is the control node, which here isn't a worker.
    expect(messages(GlobalConfigSchema, { nodes })).toEqual([
      "default node self must have the worker role",
    ]);
  });

  test("TLS certificate and key come together", () => {
    expect(messages(GlobalConfigSchema, { tls_cert: "/c.pem" })).toEqual([
      "tls_cert and tls_key are set together",
    ]);
    expect(messages(GlobalConfigSchema, { tls_cert: "/c.pem", tls_key: "/k.pem" })).toEqual([]);
  });
});

describe("agent profiles", () => {
  test.each([
    ["no argv", {}],
    ["an empty argv", { argv: [] }],
    ["an unknown task delivery", { argv: ["x"], task: "stdin" }],
    ["an unknown sandbox", { argv: ["x"], sandbox: "docker" }],
    ["an empty builtin prompt", { argv: ["x"], prompt: "builtin:" }],
    ["an absolute prompt path", { argv: ["x"], prompt: "/etc/prompt.md" }],
    ["an omac profile with task = argv", { argv: ["x"], sandbox: "omac", task: "argv" }],
  ])("rejects %s", (_, value) => {
    expect(AgentProfileSchema.safeParse(value).success).toBe(false);
  });

  test("accepts a relative prompt path", () => {
    expect(AgentProfileSchema.safeParse({ argv: ["x"], prompt: "prompts/mine.md" }).success).toBe(
      true,
    );
  });

  test("omac profiles get their task by send", () => {
    expect(effectiveTaskDelivery({ argv: ["x"], sandbox: "omac" })).toBe("send");
    expect(effectiveTaskDelivery({ argv: ["x"] })).toBe("argv");
    expect(effectiveTaskDelivery({ argv: ["x"], task: "send" })).toBe("send");
  });
});

describe("project config", () => {
  test("accepts the spec's example", () => {
    expect(messages(ProjectConfigSchema, projectExample)).toEqual([]);
  });

  test.each(["name", "key_prefix", "repo"])("requires %s", (field) => {
    const { [field as keyof typeof projectExample]: _, ...rest } = projectExample;
    expect(ProjectConfigSchema.safeParse(rest).success).toBe(false);
  });

  test.each([
    ["a lower-case key prefix", { key_prefix: "dash" }],
    ["a key prefix with a dash", { key_prefix: "DA-SH" }],
    ["an unknown integration mode", { integrate: { mode: "rebase" } }],
    ["a node without a clone", { nodes: { self: {} } }],
    ["a bad keep_worktrees", { keep_worktrees: "a week" }],
    ["a bad stop_grace", { stop_grace: "soon" }],
    ["a bad due_warning", { due_warning: "2" }],
    ["a negative max_discovered_per_run", { max_discovered_per_run: -1 }],
    ["an unknown key", { colour: "blue" }],
  ])("rejects %s", (_, override) => {
    expect(ProjectConfigSchema.safeParse({ ...projectExample, ...override }).success).toBe(false);
  });

  test("overrides the global settings", () => {
    const overrides = {
      max_reviewers: 1,
      stop_grace: "5m",
      due_warning: "1w",
      max_discovered_per_run: 0,
    };
    expect(messages(ProjectConfigSchema, { ...projectExample, ...overrides })).toEqual([]);
  });

  test("a project has a slug", () => {
    expect(ProjectSchema.safeParse({ ...projectExample, slug: "dash" }).success).toBe(true);
    expect(ProjectSchema.safeParse({ ...projectExample, slug: "Dash Board" }).success).toBe(false);
  });
});
