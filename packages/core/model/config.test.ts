import { describe, expect, test } from "bun:test";
import {
  AgentProfileSchema,
  effectiveTaskDelivery,
  GlobalConfigSchema,
  ProjectConfigSchema,
  ProjectSchema,
  parseGitAuthor,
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
      argv: ["claude"],
      model: "claude-opus-5-5",
      effort: "high",
      task: "argv",
      sandbox: "none",
      prompt: "builtin:implement",
    },
    reviewer: {
      argv: ["claude"],
      model: "claude-sonnet-5-5",
      task: "argv",
      sandbox: "none",
      prompt: "builtin:review",
    },
    planner: {
      argv: ["claude"],
      model: "claude-opus-5-5",
      task: "argv",
      sandbox: "none",
      prompt: "builtin:plan",
    },
  },
  nodes: {
    self: { roles: ["control", "worker"] },
    "gpu-box": {
      roles: ["worker"],
      runtime: "gpu-box",
      max_agents: 4,
      capabilities: ["gpu"],
      engine_url: "https://homelab.tailnet.example:7317",
    },
    laptop: {
      roles: ["worker", "client"],
      capabilities: ["company-vpn", "bitbucket:company", "omac", "mail", "slack"],
    },
  },
  inbox: { weights: { agent_blocked: 100 } },
  update: { channel: "stable", interval: "6h" },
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
  cleanup: { terminals: "at_close" },
  placement: { requires: ["company-vpn"] },
  agents: {
    reviewer: { argv: ["opencode"], model: "anthropic/claude-sonnet-4-5", sandbox: "omac" },
  },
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
  test("web_url is an HTTPS origin and nothing more", () => {
    const ok = (web_url: string) => GlobalConfigSchema.safeParse({ web_url }).success;
    for (const url of [
      "https://homelab.tailnet.example",
      "https://homelab.tailnet.example/",
      "https://homelab.tailnet.example:8443",
    ]) {
      expect(ok(url)).toBe(true);
    }
    for (const url of [
      "http://homelab.tailnet.example",
      "https://homelab.tailnet.example/board",
      "https://homelab.tailnet.example/?a",
      "https://homelab.tailnet.example#a",
      "https://user@homelab.tailnet.example",
      "https://homelab.tailnet.example:99999",
      "https://",
      "homelab.tailnet.example",
      "",
    ]) {
      expect(ok(url)).toBe(false);
    }
  });

  test("accepts the spec's example and an empty file", () => {
    expect(messages(GlobalConfigSchema, globalExample)).toEqual([]);
    expect(messages(GlobalConfigSchema, {})).toEqual([]);
  });

  test.each([
    ["an unknown key", { max_agent: 3 }],
    ["a bad bind address", { bind: "localhost" }],
    ["a port above 65535", { bind: "0.0.0.0:99999" }],
    ["port 0", { bind: "127.0.0.1:0" }],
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
    [
      "a capability with a space",
      { nodes: { self: { roles: ["control", "worker"], capabilities: ["company vpn"] } } },
    ],
    [
      "a duplicate capability",
      { nodes: { self: { roles: ["control", "worker"], capabilities: ["mail", "mail"] } } },
    ],
    ["a profile's capability with a comma", { agents: { a: { argv: ["a"], requires: ["a,b"] } } }],
    ["a bad profile name", { agents: { Reviewer: { argv: ["x"] } } }],
    ["an unknown update channel", { update: { channel: "beta" } }],
    ["an update interval under an hour", { update: { interval: "59m" } }],
    ["an update source over plain HTTP", { update: { source: "http://mirror.example" } }],
    ["an unknown [update] key", { update: { channels: "off" } }],
  ])("rejects %s", (_, value) => {
    expect(GlobalConfigSchema.safeParse(value).success).toBe(false);
  });

  test("[update] takes a channel, an interval of an hour or more and an HTTPS source (§4.6)", () => {
    expect(
      messages(GlobalConfigSchema, {
        update: { channel: "off", interval: "1h", source: "https://mirror.example/herdr-board" },
      }),
    ).toEqual([]);
    expect(messages(GlobalConfigSchema, { update: {} })).toEqual([]);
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
      'default node homelab must have the worker role; set default_node = "gpu-box"',
    ]);
    // `self` is the control node, which here isn't a worker.
    expect(messages(GlobalConfigSchema, { nodes })).toEqual([
      'default node self must have the worker role; set default_node = "gpu-box"',
    ]);
    // A control-only node: the message names the workers, or says to add one.
    expect(
      messages(GlobalConfigSchema, {
        nodes: { ...nodes, laptop: { roles: ["worker", "client"] } },
      }),
    ).toEqual([
      'default node self must have the worker role; set default_node = "gpu-box" (or another worker: laptop)',
    ]);
    expect(messages(GlobalConfigSchema, { nodes: { homelab: { roles: ["control"] } } })).toEqual([
      'default node self must have the worker role; add a worker under [nodes.<name>] and set default_node = "<name>"',
    ]);
  });

  test("accepts IPv6 and the highest port", () => {
    expect(messages(GlobalConfigSchema, { bind: "[::1]:65535" })).toEqual([]);
  });

  test("a node named self is the control node", () => {
    const nodes = { self: { roles: ["worker"] }, homelab: { roles: ["control"] } };
    expect(messages(GlobalConfigSchema, { nodes, default_node: "self" })).toContain(
      "self is the control node and must have the control role",
    );
  });

  test("public_url and a node's engine_url are http(s) URLs", () => {
    expect(messages(GlobalConfigSchema, { public_url: "https://homelab.example:7317" })).toEqual(
      [],
    );
    expect(messages(GlobalConfigSchema, { public_url: "homelab:7317" })).not.toEqual([]);
    expect(messages(GlobalConfigSchema, { public_url: "ftp://homelab" })).not.toEqual([]);
    const nodes = (engine_url: string) => ({
      nodes: { self: { roles: ["control"] }, w: { roles: ["worker"], engine_url } },
      default_node: "w",
    });
    expect(messages(GlobalConfigSchema, nodes("http://100.64.0.1:7317"))).toEqual([]);
    expect(messages(GlobalConfigSchema, nodes("not a url"))).not.toEqual([]);
  });

  test("a node's git_author is Name <email>", () => {
    const nodes = (git_author: string) => ({
      nodes: { self: { roles: ["control", "worker"], git_author } },
    });
    expect(messages(GlobalConfigSchema, nodes("Board Agent <agent@example.com>"))).toEqual([]);
    for (const bad of ["agent@example.com", "<agent@example.com>", "A <b> <c>", "A <a b@c>"]) {
      expect(messages(GlobalConfigSchema, nodes(bad))).not.toEqual([]);
    }
    expect(parseGitAuthor("  Board Agent   <agent@example.com> ")).toEqual({
      name: "Board Agent",
      email: "agent@example.com",
    });
    expect(parseGitAuthor("nobody")).toBeUndefined();
  });

  test("allow_public_bind is a boolean", () => {
    expect(messages(GlobalConfigSchema, { allow_public_bind: true })).toEqual([]);
    expect(messages(GlobalConfigSchema, { allow_public_bind: "yes" })).not.toEqual([]);
  });

  test("[github] names the App and its key file (§8.6, §12.1)", () => {
    const github = {
      app_id: 123456,
      private_key_file: "~/.config/herdr-board/github-app.pem",
      person_token_file: "~/.config/herdr-board/github-person-token",
      poll_interval: "60s",
    };
    expect(messages(GlobalConfigSchema, { github })).toEqual([]);
    expect(GlobalConfigSchema.safeParse({ github: { app_id: 1 } }).success).toBe(false);
    expect(GlobalConfigSchema.safeParse({ github: { ...github, app_id: "1" } }).success).toBe(
      false,
    );
    expect(GlobalConfigSchema.safeParse({ github: { ...github, private_key: "…" } }).success).toBe(
      false,
    );
  });

  test("[bitbucket.*] names an https address and the token's file on a node, never a token (§8.6)", () => {
    const company = {
      url: "https://bitbucket.example.com/git",
      ssh_host: "git.example.com",
      token_file: "~/.config/herdr-board/bitbucket-token",
    };
    expect(messages(GlobalConfigSchema, { bitbucket: { company } })).toEqual([]);
    for (const wrong of [
      { url: "http://bitbucket.example.com" },
      { url: "https://me:pw@bitbucket.example.com" },
      { url: "https://bitbucket.example.com/?a=b" },
      { token_file: "bitbucket-token" },
      { token: "secret" },
    ]) {
      const bitbucket = { company: { ...company, ...wrong } };
      expect(GlobalConfigSchema.safeParse({ bitbucket }).success).toBe(false);
    }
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
    ["an unknown builtin prompt", { argv: ["x"], prompt: "builtin:triage" }],
    ["an absolute prompt path", { argv: ["x"], prompt: "/etc/prompt.md" }],
    ["a prompt path in the home folder", { argv: ["x"], prompt: "~/x.md" }],
    ["a prompt path that climbs out", { argv: ["x"], prompt: "../../etc/passwd" }],
    ["a prompt path that climbs out midway", { argv: ["x"], prompt: "prompts/../../x.md" }],
    ["a Windows prompt path", { argv: ["x"], prompt: "C:\\x.md" }],
    ["an omac profile with task = argv", { argv: ["claude"], sandbox: "omac", task: "argv" }],
  ])("rejects %s", (_, value) => {
    expect(AgentProfileSchema.safeParse(value).success).toBe(false);
  });

  test("accepts a relative prompt path", () => {
    expect(AgentProfileSchema.safeParse({ argv: ["x"], prompt: "prompts/mine.md" }).success).toBe(
      true,
    );
  });

  test("omac profiles get their task by send", () => {
    expect(effectiveTaskDelivery({ argv: ["claude"], sandbox: "omac" })).toBe("send");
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
    ["an unknown cleanup.terminals", { cleanup: { terminals: "never" } }],
    ["an unknown placement key", { placement: { node: "gpu-box" } }],
    ["an empty requirement", { placement: { requires: [""] } }],
    ["an unknown cleanup key", { cleanup: { worktrees: "7d" } }],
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

  test("a project has a slug and an effective workflow", () => {
    const workflow = {
      states: [
        { id: "todo", name: "To do", category: "todo" },
        { id: "done", name: "Done", category: "done" },
      ],
      transitions: [{ from: "todo", to: "done", actor: ["human"] }],
    };
    const project = { ...projectExample, slug: "dash", workflow };
    expect(messages(ProjectSchema, project)).toEqual([]);
    expect(ProjectSchema.safeParse({ ...project, slug: "Dash Board" }).success).toBe(false);
    expect(ProjectSchema.safeParse({ ...projectExample, slug: "dash" }).success).toBe(false);
    const stuck = { ...project, workflow: { ...workflow, transitions: [] } };
    expect(messages(ProjectSchema, stuck)).toEqual(["no done state can be reached from todo"]);
  });

  test("keeps the name as written", () => {
    expect(ProjectConfigSchema.parse({ ...projectExample, name: " Dash " }).name).toBe(" Dash ");
    expect(ProjectConfigSchema.safeParse({ ...projectExample, name: "  " }).success).toBe(false);
  });
});
