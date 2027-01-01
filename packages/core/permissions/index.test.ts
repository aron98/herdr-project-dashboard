import { describe, expect, test } from "bun:test";
import { readiness } from "../dispatch/index.ts";
import type { GlobalConfig, ProjectConfig } from "../model/config.ts";
import type { Ticket } from "../model/ticket.ts";
import { DEFAULT_WORKFLOW } from "../workflow/default.ts";
import {
  codeProfiles,
  grantedPermissions,
  isSshRepo,
  permissionSetViews,
  permissionWait,
  projectPermissionProblems,
  setsEnforced,
  unknownRequestedSets,
  unsandboxedProfiles,
} from "./index.ts";

const omac = { argv: ["claude"], sandbox: "omac" as const, task: "send" as const };

/** Every profile that runs the default workflow's code, sandboxed. */
const sandboxed: GlobalConfig = {
  agents: { implementer: omac, reviewer: omac, planner: omac, chat: omac },
  permissions: {
    registries: { network: ["registry.npmjs.org"], write: ["~/.bun/install/cache"] },
    mail: {
      description: "Send mail",
      skills: ["mail"],
      secrets: ["team-mail"],
      requires: ["mail"],
    },
    push: { git_push: true },
  },
};

const unsandboxed: GlobalConfig = { permissions: sandboxed.permissions };

function project(fields: Partial<ProjectConfig> = {}) {
  return {
    name: "Dash",
    key_prefix: "DASH",
    repo: "git@github.com:aron98/dash.git",
    workflow: DEFAULT_WORKFLOW,
    ...fields,
  };
}

function ticket(fields: Partial<Ticket> = {}): Ticket {
  return {
    key: "DASH-1",
    type: "task",
    title: "Install",
    status: "refined",
    created: "2026-11-01T00:00:00Z",
    updated: "2026-11-01T00:00:00Z",
    body: "",
    ...fields,
  };
}

describe("granted sets (§7.12)", () => {
  test("an implementation run gets default and the pre-approved sets its ticket asks for", () => {
    const t = ticket({ permissions: ["mail", { set: "registries", by: "agent:r_1" }] });
    expect(
      grantedPermissions("implement", t, { permissions: { approved: ["registries"] } }, true),
    ).toEqual({ sets: ["default", "registries"], pre_approved: ["registries"], enforced: true });
    expect(grantedPermissions("implement", ticket(), {}, false)).toEqual({
      sets: ["default"],
      pre_approved: [],
      enforced: false,
    });
  });

  test("no sandbox enforces a set until M16.4 passes omac the run's sandbox profile", () => {
    // M16.4: omac runs record enforced: true once `--sandbox-profile` carries the sets.
    expect(setsEnforced("omac")).toBe(false);
    expect(setsEnforced("none")).toBe(false);
    expect(setsEnforced(undefined)).toBe(false);
  });

  test("review and planning runs get readonly, whatever the ticket asks for", () => {
    const t = ticket({ permissions: ["registries"] });
    const approved = { permissions: { approved: ["registries"] } };
    for (const kind of ["review", "plan"] as const) {
      expect(grantedPermissions(kind, t, approved, false)).toEqual({
        sets: ["readonly"],
        pre_approved: [],
        enforced: false,
      });
    }
  });
});

describe("why a ticket waits for its sets (§7.1 rule 5)", () => {
  const approved = { permissions: { approved: ["registries"] } };

  test("pre-approved sets, or none, don't hold it back", () => {
    expect(permissionWait(ticket(), sandboxed, approved)).toBeUndefined();
    expect(permissionWait(ticket({ permissions: ["registries"] }), sandboxed, approved)).toBe(
      undefined,
    );
  });

  test("a set the config doesn't define: unknown permission set", () => {
    expect(
      permissionWait(ticket({ permissions: ["gpu", "registries"] }), sandboxed, approved),
    ).toBe("unknown permission set: gpu");
    expect(permissionWait(ticket({ permissions: ["default"] }), sandboxed, approved)).toBe(
      "unknown permission set: default",
    );
    expect(unknownRequestedSets(ticket({ permissions: ["gpu", "mail"] }), sandboxed)).toEqual([
      "gpu",
    ]);
  });

  test("a set the project doesn't pre-approve needs sign-off, unless granted for the next run", () => {
    const t = ticket({ permissions: ["registries", "mail", "push"] });
    expect(permissionWait(t, sandboxed, approved)).toBe(
      "permission sets mail, push need the person's sign-off",
    );
    expect(permissionWait(t, sandboxed, approved, ["mail", "push"])).toBeUndefined();
  });

  test("readiness says so, before the workflow's guards", () => {
    const t = ticket({ permissions: ["mail"] });
    const result = readiness(t, [t], [], {
      workflow: DEFAULT_WORKFLOW,
      now: new Date("2026-12-01T00:00:00Z"),
      maxRounds: 3,
      humanReview: "risk",
      permissionWait: (x) => permissionWait(x, sandboxed, approved),
    });
    expect(result).toEqual({
      ready: false,
      reason: "permission set mail needs the person's sign-off",
    });
    const ok = readiness(ticket({ permissions: ["registries"] }), [], [], {
      workflow: DEFAULT_WORKFLOW,
      now: new Date("2026-12-01T00:00:00Z"),
      maxRounds: 3,
      humanReview: "risk",
      permissionWait: (x) => permissionWait(x, sandboxed, approved),
    });
    expect(ok.ready).toBe(true);
  });
});

describe("sandboxes (§7.12)", () => {
  test("the profiles that run a project's code: implementer, dispatch and review effects, planner, chat", () => {
    expect(codeProfiles(DEFAULT_WORKFLOW)).toEqual([
      { profile: "implementer", role: "implementation" },
      { profile: "reviewer", role: "review" },
      { profile: "planner", role: "planning" },
      { profile: "chat", role: "chat" },
    ]);
  });

  test("a project runs unsandboxed when any of them has no sandbox, a project's own included", () => {
    expect(unsandboxedProfiles(project(), sandboxed)).toEqual([]);
    expect(unsandboxedProfiles(project(), {}).map((p) => p.profile)).toEqual([
      "implementer",
      "reviewer",
      "planner",
      "chat",
    ]);
    expect(
      unsandboxedProfiles(project({ agents: { reviewer: { argv: ["claude"] } } }), sandboxed),
    ).toEqual([{ profile: "reviewer", role: "review" }]);
  });

  test("SSH remotes", () => {
    expect(isSshRepo("git@github.com:a/b.git")).toBe(true);
    expect(isSshRepo("ssh://git@host/a/b")).toBe(true);
    expect(isSshRepo("https://github.com/a/b.git")).toBe(false);
    expect(isSshRepo("/srv/git/b")).toBe(false);
  });
});

describe("a project's sets against the global config (§12.1, §12.2)", () => {
  const errors = (p: ReturnType<typeof project>, global: GlobalConfig) =>
    projectPermissionProblems("dash", p, global).errors;

  test("a sandboxed project may pre-approve any defined set", () => {
    expect(
      errors(project({ permissions: { approved: ["registries", "mail", "push"] } }), sandboxed),
    ).toEqual([]);
  });

  test("an undefined or built-in set can't be pre-approved", () => {
    expect(errors(project({ permissions: { approved: ["gpu", "default"] } }), sandboxed)).toEqual([
      {
        field: "permissions.approved.0",
        message: "unknown permission set gpu: config.toml has no [permissions.gpu]",
      },
      {
        field: "permissions.approved.1",
        message: "default is built in: every run gets it, so it isn't pre-approved",
      },
    ]);
  });

  test("git_push needs an SSH repo", () => {
    expect(
      errors(
        project({ repo: "https://github.com/a/b.git", permissions: { approved: ["push"] } }),
        sandboxed,
      ),
    ).toEqual([
      {
        field: "permissions.approved.0",
        message: "push has git_push, which needs an SSH remote: the project's repo is HTTPS",
      },
    ]);
  });

  test("an unsandboxed project can't pre-approve git_push, skills or secrets, naming the profiles", () => {
    expect(
      errors(project({ permissions: { approved: ["registries", "mail"] } }), unsandboxed),
    ).toEqual([
      {
        field: "permissions.approved.1",
        message:
          "mail has skills, secrets, which mean nothing without a sandbox: project dash runs unsandboxed (implementer (implementation), reviewer (review), planner (planning), chat (chat) without one)",
      },
    ]);
  });

  test("an unsandboxed project is warned about once sets are configured", () => {
    expect(projectPermissionProblems("dash", project(), unsandboxed).warnings).toEqual([
      {
        message:
          "project dash runs unsandboxed: implementer (implementation) runs this project's code without a sandbox; reviewer (review) runs this project's code without a sandbox; planner (planning) runs this project's code without a sandbox; chat (chat) runs this project's code without a sandbox",
      },
    ]);
    expect(projectPermissionProblems("dash", project(), {}).warnings).toEqual([]);
    expect(projectPermissionProblems("dash", project(), sandboxed).warnings).toEqual([]);
  });

  test("no set's read or write opens the project's clone", () => {
    const global: GlobalConfig = {
      ...sandboxed,
      permissions: { src: { read: ["~/src"] }, build: { write: ["~/src/dash/target"] } },
    };
    expect(
      errors(project({ nodes: { self: { clone: "~/src/dash" } } }), global).map((e) => e.message),
    ).toEqual([
      "[permissions.src] read: ~/src holds project dash's clone (~/src/dash), which no set may open",
      "[permissions.build] write: ~/src/dash/target is inside project dash's clone (~/src/dash), which no set may open",
    ]);
  });
});

describe("GET /v1/permissions's view", () => {
  test("default and readonly first, then the sets by name, with the projects that pre-approve them", () => {
    const views = permissionSetViews(
      { permissions: { ...sandboxed.permissions, default: { network: ["a.example"] } } },
      [{ slug: "dash", permissions: { approved: ["registries"] } }, { slug: "site" }],
    );
    expect(views.map((v) => [v.name, v.builtin, v.approved_by])).toEqual([
      ["default", true, []],
      ["readonly", true, []],
      ["mail", false, []],
      ["push", false, []],
      ["registries", false, ["dash"]],
    ]);
    expect(views[0]?.network).toEqual(["a.example"]);
    expect(views[2]).toMatchObject({
      description: "Send mail",
      skills: ["mail"],
      secrets: ["team-mail"],
      requires: ["mail"],
      git_push: false,
    });
  });
});
