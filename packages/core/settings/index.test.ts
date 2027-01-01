import { describe, expect, test } from "bun:test";
import {
  effectiveGlobal,
  effectiveProject,
  elevatedChanges,
  notEditable,
  SETTINGS,
  settingChanges,
  settingInfo,
} from "./index.ts";

describe("SETTINGS", () => {
  test("lists each setting once per file, with the ones that stay in files", () => {
    const keys = SETTINGS.map((s) => `${s.file}:${s.setting}`);
    expect(new Set(keys).size).toBe(keys.length);
    expect(notEditable("global").sort()).toEqual(
      ["bind", "data_dir", "tls_cert", "tls_key", "web_url", "worktree_root"].sort(),
    );
    expect(notEditable("project").sort()).toEqual(["key_prefix", "slug"]);
    expect(SETTINGS.filter((s) => s.elevated).map((s) => s.setting)).toEqual([
      "allow_public_bind",
      "agents.<name>.sandbox",
      "sync.repo",
      "sync.people",
      "permissions.<name>",
      "permissions.<name>.description",
      "permissions.<name>.read",
      "permissions.<name>.write",
      "permissions.<name>.network",
      "permissions.<name>.skills",
      "permissions.<name>.secrets",
      "permissions.<name>.git_push",
      "permissions.<name>.requires",
      "permissions.approved",
    ]);
  });

  test("finds a setting by its dotted path, a node or profile name matching <name>", () => {
    expect(settingInfo("global", "nodes.gpu-box.roles")?.takes_effect).toBe("node_check");
    expect(settingInfo("project", "nodes.gpu-box.clone")?.takes_effect).toBe("new_runs");
    expect(settingInfo("project", "nodes.gpu-box.roles")).toBeUndefined();
    expect(settingInfo("project", "review.human")?.file).toBe("both");
    expect(settingInfo("global", "inbox.weights.due")?.default).toBe(60);
  });
});

describe("settingChanges", () => {
  test("names each changed setting with how it takes effect", () => {
    const changes = settingChanges(
      "global",
      {
        max_agents: 3,
        review: { human: "risk" },
        agents: { implementer: { argv: ["claude"] } },
        nodes: { self: { roles: ["control", "worker"] } },
      },
      {
        max_agents: 4,
        allow_public_bind: true,
        review: { human: "always" },
        agents: { implementer: { argv: ["claude"], sandbox: "omac" } },
        nodes: { self: { roles: ["control"] }, "gpu-box": { roles: ["worker"] } },
      },
    );
    expect(changes).toEqual([
      { setting: "max_agents", from: 3, to: 4, takes_effect: "now" },
      { setting: "review.human", from: "risk", to: "always", takes_effect: "now" },
      {
        setting: "agents.implementer",
        from: { argv: ["claude"] },
        to: { argv: ["claude"], sandbox: "omac" },
        takes_effect: "new_runs",
      },
      {
        setting: "nodes.self.roles",
        from: ["control", "worker"],
        to: ["control"],
        takes_effect: "node_check",
      },
      {
        setting: "nodes.gpu-box",
        from: null,
        to: { roles: ["worker"] },
        takes_effect: "node_check",
      },
      { setting: "allow_public_bind", from: null, to: true, takes_effect: "restart" },
    ]);
  });

  test("a node removed takes effect at once; a project's clone for new runs", () => {
    expect(settingChanges("global", { nodes: { a: { roles: ["worker"] } } }, {})).toEqual([
      { setting: "nodes.a", from: { roles: ["worker"] }, to: null, takes_effect: "now" },
    ]);
    expect(settingChanges("project", {}, { nodes: { a: { clone: "~/x" } } })).toEqual([
      { setting: "nodes.a.clone", from: null, to: "~/x", takes_effect: "new_runs" },
    ]);
  });
});

describe("settingChanges of permission sets", () => {
  test("a set is one setting, for runs that start after the change", () => {
    expect(
      settingChanges(
        "global",
        { permissions: { mail: { skills: ["mail"] } } },
        { permissions: { mail: { skills: ["mail"], secrets: ["team-mail"] } } },
      ),
    ).toEqual([
      {
        setting: "permissions.mail",
        from: { skills: ["mail"] },
        to: { skills: ["mail"], secrets: ["team-mail"] },
        takes_effect: "new_runs",
      },
    ]);
    expect(
      settingChanges("project", {}, { permissions: { approved: ["mail"] } }).map((c) => [
        c.setting,
        c.takes_effect,
      ]),
    ).toEqual([["permissions.approved", "new_runs"]]);
  });
});

describe("elevatedChanges", () => {
  const none = { argv: ["claude"] };
  const omac = { argv: ["claude"], sandbox: "omac" as const, task: "send" as const };

  test("allow_public_bind and a changed sandbox need confirmation", () => {
    expect(elevatedChanges("global", {}, { allow_public_bind: true })).toEqual([
      "allow_public_bind",
    ]);
    expect(elevatedChanges("global", {}, { allow_public_bind: false })).toEqual([]);
    // Linking (§12.5): it may publish the tickets, and people may change them.
    expect(elevatedChanges("project", {}, { sync: {} })).toEqual(["sync.repo", "sync.people"]);
    const linked = { sync: { people: ["octo"] } };
    expect(elevatedChanges("project", linked, { sync: { people: ["OCTO"] } })).toEqual([]);
    expect(elevatedChanges("project", linked, { sync: { people: ["octo", "x"] } })).toEqual([
      "sync.people",
    ]);
    expect(elevatedChanges("project", linked, {})).toEqual([]);
    expect(
      elevatedChanges(
        "global",
        { agents: { implementer: omac } },
        { agents: { implementer: none } },
      ),
    ).toEqual(["agents.implementer.sandbox"]);
    expect(
      elevatedChanges(
        "global",
        { agents: { implementer: none } },
        { agents: { implementer: { argv: ["other"] } } },
      ),
    ).toEqual([]);
  });

  test("any change to a permission set, default included, needs confirmation (§12.5)", () => {
    const registries = { network: ["registry.npmjs.org"] };
    expect(elevatedChanges("global", {}, { permissions: { registries } })).toEqual([
      "permissions.registries",
    ]);
    expect(
      elevatedChanges(
        "global",
        { permissions: { registries, default: { network: ["a.example"] } } },
        { permissions: { registries: { ...registries, description: "Install" } } },
      ),
    ).toEqual(["permissions.registries", "permissions.default"]);
    expect(
      elevatedChanges("global", { permissions: { registries } }, { permissions: { registries } }),
    ).toEqual([]);
  });

  test("a project's pre-approved sets need confirmation when they change", () => {
    expect(elevatedChanges("project", {}, { permissions: { approved: ["registries"] } })).toEqual([
      "permissions.approved",
    ]);
    expect(
      elevatedChanges(
        "project",
        { permissions: { approved: ["registries"] } },
        { permissions: { approved: ["registries"] } },
      ),
    ).toEqual([]);
    expect(elevatedChanges("project", {}, { permissions: { approved: [] } })).toEqual([]);
  });

  test("adding a profile counts when its sandbox is none", () => {
    expect(elevatedChanges("global", {}, { agents: { x: none } })).toEqual(["agents.x.sandbox"]);
    expect(elevatedChanges("global", {}, { agents: { x: omac } })).toEqual([]);
  });

  test("removing a profile counts when the one that then applies has another sandbox", () => {
    expect(elevatedChanges("global", { agents: { implementer: omac } }, {})).toEqual([
      "agents.implementer.sandbox",
    ]);
    expect(elevatedChanges("global", { agents: { implementer: none } }, {})).toEqual([]);
    expect(elevatedChanges("global", { agents: { custom: omac } }, {})).toEqual([]);
    expect(
      elevatedChanges("project", { agents: { reviewer: none } }, {}, { reviewer: omac }),
    ).toEqual(["agents.reviewer.sandbox"]);
  });
});

describe("effective settings", () => {
  test("fills in the built-in values and says where each comes from", () => {
    const { effective, sources } = effectiveGlobal({
      max_agents: 5,
      review: { human: "never" },
      agents: { reviewer: { argv: ["opencode"] } },
      inbox: { weights: { due: 1 } },
    });
    expect(effective.max_agents).toBe(5);
    expect(effective.max_reviewers).toBe(2);
    expect(effective.review).toEqual({ human: "never", max_rounds: 3 });
    expect((effective.agents as Record<string, unknown>).reviewer).toEqual({ argv: ["opencode"] });
    expect((effective.nodes as Record<string, unknown>).self).toEqual({
      roles: ["control", "worker"],
    });
    expect(sources.max_agents).toBe("global");
    expect(sources.max_reviewers).toBe("builtin");
    expect(sources["review.human"]).toBe("global");
    expect(sources["review.max_rounds"]).toBe("builtin");
    expect(sources["agents.reviewer"]).toBe("global");
    expect(sources["agents.implementer"]).toBe("builtin");
    expect(sources["inbox.weights.due"]).toBe("global");
    expect(sources["inbox.weights.draft"]).toBe("builtin");
    expect(sources["nodes.self.roles"]).toBe("builtin");
  });

  test("declared nodes replace the single default node", () => {
    const { effective, sources } = effectiveGlobal({
      nodes: { homelab: { roles: ["control", "worker"] } },
    });
    expect(Object.keys(effective.nodes as object)).toEqual(["homelab"]);
    expect(sources["nodes.self.roles"]).toBeUndefined();
    expect(sources["nodes.homelab.roles"]).toBe("global");
  });

  test("a project's settings go over the global ones", () => {
    const { effective, sources } = effectiveProject(
      { max_agents: 5, due_warning: "3d", bind: "127.0.0.1:1" },
      { name: "Dash", key_prefix: "DASH", repo: "r", due_warning: "1d" },
    );
    expect(effective.max_agents).toBe(5);
    expect(effective.due_warning).toBe("1d");
    expect(effective.bind).toBeUndefined();
    expect(effective.keep_worktrees).toBe("7d");
    expect(sources.max_agents).toBe("global");
    expect(sources.due_warning).toBe("project");
    expect(sources.max_reviewers).toBe("builtin");
    expect(sources.name).toBe("project");
  });
});
