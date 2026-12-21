import { describe, expect, test } from "bun:test";
import { GlobalConfigSchema, ProjectConfigSchema } from "./config.ts";
import { closedClone, closedPathReason, pathRelation, pathSegments } from "./permission-paths.ts";
import { PermissionSetSchema, permissionRequests, RunPermissionsSchema } from "./permissions.ts";
import { TicketFrontMatterSchema } from "./ticket.ts";

function messages(
  schema: {
    safeParse(v: unknown): { error?: { issues: { path: PropertyKey[]; message: string }[] } };
  },
  value: unknown,
): string[] {
  return (schema.safeParse(value).error?.issues ?? []).map(
    (i) => `${i.path.map(String).join(".")}: ${i.message}`,
  );
}

/** The example of §7.12. */
const example = {
  registries: {
    description: "Install dependencies",
    network: ["registry.npmjs.org", "crates.io", "static.crates.io"],
    write: ["~/.bun/install/cache", "~/.cargo/registry"],
  },
  mail: {
    description: "Send mail as the team",
    skills: ["mail"],
    secrets: ["team-mail"],
    requires: ["mail"],
  },
};

describe("[permissions.<name>] (§7.12, §12.1)", () => {
  test("the spec's example is valid", () => {
    expect(messages(GlobalConfigSchema, { permissions: example })).toEqual([]);
  });

  test("names are lower case letters, digits and -", () => {
    expect(messages(GlobalConfigSchema, { permissions: { "gpu-2": {} } })).toEqual([]);
    expect(messages(GlobalConfigSchema, { permissions: { Mail: {} } })).toHaveLength(1);
    expect(messages(GlobalConfigSchema, { permissions: { mail_x: {} } })).toHaveLength(1);
  });

  test("unknown keys, bad hosts and relative paths are refused", () => {
    expect(messages(PermissionSetSchema, { harness: "claude" })).toHaveLength(1);
    expect(messages(PermissionSetSchema, { network: ["*.example.com:443", "a.b:1"] })).toEqual([]);
    expect(messages(PermissionSetSchema, { network: ["https://a.example"] })).toHaveLength(1);
    expect(messages(PermissionSetSchema, { network: ["a.example:70000"] })).toHaveLength(1);
    expect(messages(PermissionSetSchema, { read: ["cache"] })).toHaveLength(1);
    expect(messages(PermissionSetSchema, { read: ["~/a/../.ssh"] })).toHaveLength(1);
    expect(messages(PermissionSetSchema, { skills: ["mail", "mail"] })).toHaveLength(1);
  });

  test("paths are literal: glob characters are refused", () => {
    for (const entry of ["~/*", "~/.ss?", "/home/[a-z]*/.ssh", "~/cache/*.tgz"]) {
      expect(messages(PermissionSetSchema, { read: [entry] }), entry).toEqual([
        "read.0: a path is literal: it has no *, ? or [",
      ]);
    }
    expect(messages(PermissionSetSchema, { write: ["~/.cache/a]b"] })).toEqual([]);
  });

  test("readonly can't be configured, and default can't push", () => {
    expect(messages(GlobalConfigSchema, { permissions: { readonly: {} } })).toEqual([
      "permissions.readonly: readonly is built in and can't be configured (§7.12)",
    ]);
    expect(messages(GlobalConfigSchema, { permissions: { default: { git_push: true } } })).toEqual([
      "permissions.default.git_push: git_push can't be set on default: every implementation run gets default (§7.12)",
    ]);
    expect(
      messages(GlobalConfigSchema, { permissions: { default: { network: ["a.example"] } } }),
    ).toEqual([]);
  });

  test("read and write can't open the home folder, ~/.ssh or the board's folders", () => {
    const refused = (kind: "read" | "write", entry: string, config: object = {}) =>
      messages(GlobalConfigSchema, { ...config, permissions: { x: { [kind]: [entry] } } });
    for (const entry of [
      "~",
      "/",
      "/home",
      "/Users",
      "/home/alice",
      "~/.ssh",
      "~/.ssh/id_ed25519",
      "/home/alice/.ssh/",
      "/root/.ssh",
      "~/.config/herdr-board",
      "~/.config/herdr-board/token",
      "~/.herdr-board",
      "~/.herdr-board/repos/dash",
      "~/.herdr-board/worktrees/dash/DASH-1",
      "~/.local/share/herdr-board",
      "~/.local",
      "~/.git-credentials",
      "/home/alice/.git-credentials",
      // macOS's file systems ignore case.
      "~/.SSH",
      "~/.Ssh/id_ed25519",
      "/Users/bob/.ssh",
      "/users/bob/.ssh",
      "~/.Config/Herdr-Board",
      "~/.HERDR-BOARD/repos",
      // macOS's root home, and what holds it.
      "/var/root",
      "/var/root/.ssh",
      "/private/var/root/.ssh",
      "/var",
      "/private",
      "/private/var",
      // Fedora Atomic's homes, and macOS's firmlink of /Users.
      "/var/home/alice/.ssh",
      "/var/home",
      "/System/Volumes/Data/Users/bob/.ssh",
      "/System/Volumes/Data/Users",
      "/System",
      // Look-alikes outside ASCII a file system may fold to a closed name.
      "~/.\u017Fsh",
      "~/.s\u0301sh/id_ed25519",
      "/home/alice/.\uFF53\uFF53h",
      "~/.config/herdr-boar\u1E0D",
    ]) {
      expect(refused("read", entry), entry).toHaveLength(1);
      expect(refused("write", entry), entry).toHaveLength(1);
    }
    expect(refused("read", "~/.cache/bun")).toEqual([]);
    expect(refused("read", "/opt/data")).toEqual([]);
    expect(refused("read", "/var/cache/apt")).toEqual([]);
    // Outside ASCII, but no closed name's look-alike.
    expect(refused("read", "~/.cache/caf\u00E9")).toEqual([]);
    expect(refused("read", "~/\u6587\u66F8")).toEqual([]);
    // /Users/Shared is no one's home folder.
    expect(refused("write", "/Users/Shared/cache")).toEqual([]);
    expect(refused("read", "/Users/Shared")).toEqual([]);
    expect(refused("read", "/System/Volumes/Data/Users/Shared/x")).toEqual([]);
    // The configured data folder and worktree root, not only the defaults.
    expect(refused("write", "/srv/board/data", { data_dir: "/srv/board" })).toHaveLength(1);
    expect(refused("read", "/wt", { worktree_root: "/wt/" })).toHaveLength(1);
  });

  test("write can't open ~/.config, ~/.local/bin, ~/.gitconfig or a shell startup file; read can", () => {
    const refused = (kind: "read" | "write", entry: string) =>
      messages(GlobalConfigSchema, { permissions: { x: { [kind]: [entry] } } });
    for (const entry of [
      "~/.config/fish",
      "~/.config/git/config",
      "~/.local/bin",
      "~/.bashrc",
      "~/.zshrc",
      // The global git config, which the engine's own git commands read unchecked.
      "~/.gitconfig",
      "~/.GitConfig",
      "/home/alice/.gitconfig",
      "/Users/bob/.gitconfig",
      "/root/.gitconfig",
      "/var/root/.gitconfig",
    ]) {
      expect(refused("write", entry), entry).toHaveLength(1);
      expect(refused("read", entry), entry).toEqual([]);
    }
    // ~/.config holds the board's config folder, so it is closed to read too.
    expect(refused("write", "~/.config")).toHaveLength(1);
    expect(refused("read", "~/.config")).toHaveLength(1);
    expect(refused("write", "~/.bun/install/cache")).toEqual([]);
    expect(refused("write", "~/.gitconfig-work")).toEqual([]);
  });
});

describe("paths", () => {
  test("a node user's absolute home path reads as ~", () => {
    expect(pathSegments("/home/alice/.ssh/")).toEqual(["~", ".ssh"]);
    expect(pathSegments("/Users/bob")).toEqual(["~"]);
    expect(pathSegments("/root")).toEqual(["~"]);
    expect(pathSegments("/var/root/.ssh")).toEqual(["~", ".ssh"]);
    expect(pathSegments("/private/var/root")).toEqual(["~"]);
    expect(pathSegments("/Users/Shared/x")).toEqual(["", "users", "shared", "x"]);
    expect(pathSegments("/var/home/alice/.ssh")).toEqual(["~", ".ssh"]);
    expect(pathSegments("/var/home")).toEqual(["", "var", "home"]);
    expect(pathSegments("/System/Volumes/Data/Users/bob/.config")).toEqual(["~", ".config"]);
    expect(pathSegments("/System/Volumes/Data/Users/Shared")).toEqual([
      "",
      "system",
      "volumes",
      "data",
      "users",
      "shared",
    ]);
    expect(pathSegments("~/.SSH")).toEqual(["~", ".ssh"]);
    expect(pathSegments("/opt//x")).toEqual(["", "opt", "x"]);
    expect(pathSegments("relative")).toBeUndefined();
  });

  test("relations compare whole segments", () => {
    expect(pathRelation("~/.ssh", "~/.ssh")).toBe("same");
    expect(pathRelation("~", "~/.ssh")).toBe("holds");
    expect(pathRelation("~/.ssh/config", "~/.ssh")).toBe("inside");
    expect(pathRelation("~/.sshx", "~/.ssh")).toBe("apart");
  });

  test("a clone: no entry is or holds it; its git folder is closed inside; write is closed inside it", () => {
    const read = closedClone("~/src/dash", "dash", "read");
    const write = closedClone("~/src/dash", "dash", "write");
    expect(closedPathReason("~/src", read)).toContain("project dash's clone");
    expect(closedPathReason("~/src/dash/docs", read)).toBeUndefined();
    expect(closedPathReason("~/src/dash/.git/hooks", read)).toContain("git folder");
    expect(closedPathReason("~/src/dash/node_modules", write)).toContain("clone");
    expect(closedPathReason("~/src/other", write)).toBeUndefined();
  });
});

describe("[permissions] approved (§12.2)", () => {
  const project = { name: "Dash", key_prefix: "DASH", repo: "git@github.com:a/b.git" };

  test("lists set names, each once", () => {
    expect(
      messages(ProjectConfigSchema, { ...project, permissions: { approved: ["registries"] } }),
    ).toEqual([]);
    expect(
      messages(ProjectConfigSchema, { ...project, permissions: { approved: ["a", "a"] } }),
    ).toHaveLength(1);
    expect(
      messages(ProjectConfigSchema, { ...project, permissions: { sets: ["a"] } }),
    ).toHaveLength(1);
  });
});

describe("a ticket's permissions (§5.2)", () => {
  const ticket = {
    key: "DASH-1",
    type: "task",
    title: "Mail the notes",
    status: "backlog",
    created: "2026-11-29T16:40:00Z",
    updated: "2026-11-29T16:40:00Z",
  };

  test("entries name the set and who asked; a bare name is asked by human", () => {
    const permissions = [
      "registries",
      { set: "mail", by: "agent:R-118", reason: "Mail the release notes" },
      { set: "push", by: "schedule:weekly-deps" },
    ];
    const parsed = TicketFrontMatterSchema.parse({ ...ticket, permissions });
    expect(parsed.permissions).toEqual(permissions);
    expect(permissionRequests(parsed)).toEqual([
      { set: "registries", by: "human" },
      { set: "mail", by: "agent:R-118", reason: "Mail the release notes" },
      { set: "push", by: "schedule:weekly-deps" },
    ]);
  });

  test("each set once, and who asked is human, schedule:<id> or agent:<run>", () => {
    expect(
      messages(TicketFrontMatterSchema, {
        ...ticket,
        permissions: ["mail", { set: "mail", by: "human" }],
      }),
    ).toEqual(["permissions.1: duplicate entry mail"]);
    expect(
      messages(TicketFrontMatterSchema, { ...ticket, permissions: [{ set: "mail", by: "robot" }] }),
    ).toHaveLength(1);
  });
});

describe("a run's permissions (§5.3)", () => {
  test("records the granted sets, the pre-approved ones and whether they are enforced", () => {
    expect(
      RunPermissionsSchema.safeParse({
        sets: ["default", "registries"],
        pre_approved: ["registries"],
        enforced: false,
      }).success,
    ).toBe(true);
    expect(
      RunPermissionsSchema.safeParse({ sets: [], pre_approved: [], enforced: true }).success,
    ).toBe(false);
  });
});
