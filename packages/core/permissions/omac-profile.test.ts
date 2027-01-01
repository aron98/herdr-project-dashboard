import { describe, expect, test } from "bun:test";
import type { GlobalConfig } from "../model/config.ts";
import {
  type OmacNodeFacts,
  type OmacProfile,
  type OmacProfileRequest,
  omacProfile,
  pathsToFind,
  providerHosts,
  unappliedKeys,
} from "./omac-profile.ts";

const permissions: GlobalConfig["permissions"] = {
  registries: {
    network: ["Registry.example.com"],
    read: ["~/data/list.txt"],
    write: ["~/.cache/pkg"],
  },
  mail: { skills: ["mail"] },
  push: { git_push: true },
  secret: { secrets: ["team-mail"] },
  port: { network: ["db.example.com:5432"] },
};

const node = (more: Partial<OmacNodeFacts> = {}): OmacNodeFacts => ({
  home: "/home/dev",
  worktree: "/home/dev/.herdr-board/worktrees/dash/DASH-1",
  git: "/home/dev/.herdr-board/clones/dash/.git",
  admin: "/home/dev/.herdr-board/clones/dash/.git/worktrees/DASH-1",
  gitConfig: "/home/dev/.herdr-board/runs/board-r_1",
  paths: new Map([
    ["~/data/list.txt", { real: "/home/dev/data/list.txt", directory: false }],
    ["~/.cache/pkg", { real: "/home/dev/.cache/pkg", directory: true }],
    [
      "~/.agents/skills/board-bridge",
      { real: "/home/dev/.agents/skills/board-bridge", directory: true },
    ],
  ]),
  skills: ["board-bridge"],
  skillFolders: [],
  worktreeSkills: false,
  worktreeSettings: [],
  harness: { folders: new Map(), programs: [], interpreters: [], opened: [], searched: [] },
  ...more,
});

const request = (sets: string[], more: Partial<OmacProfileRequest> = {}): OmacProfileRequest => ({
  run: "r_1",
  sets,
  global: { permissions },
  defaults: { data_dir: "~/.local/share/herdr-board", worktree_root: "~/.herdr-board/worktrees" },
  harness: "claude",
  omacHarness: "claude-code",
  node: node(),
  ...more,
});

function profile(sets: string[], more?: Partial<OmacProfileRequest>): OmacProfile {
  const result = omacProfile(request(sets, more));
  if (!result.ok) throw new Error(result.problems.join("; "));
  return result.profile;
}

function problems(sets: string[], more?: Partial<OmacProfileRequest>): string {
  const result = omacProfile(request(sets, more));
  if (result.ok) throw new Error("the profile was made");
  return result.problems.join("; ");
}

describe("a run's omac profile (§7.12)", () => {
  test("default: its worktree and what a commit needs, its model's hosts, nothing else", () => {
    const { git, gitConfig, admin, worktree } = node();
    expect(profile(["default"])).toEqual({
      meta: { name: "board-r_1" },
      workdir: { access: "none" },
      filesystem: {
        read: [
          git,
          gitConfig,
          "/home/dev/.agents/skills/board-bridge",
          `${worktree}/.git`,
          `${admin}/commondir`,
          `${admin}/gitdir`,
          `${admin}/config.worktree`,
          `${git}/objects/info`,
        ],
        allow: [
          worktree,
          `${git}/objects`,
          `${git}/refs/heads/board`,
          `${git}/logs/refs/heads/board`,
          admin,
        ],
      },
      network: {
        mode: "filtered",
        enforcement: "kernel",
        allow_domain: ["api.anthropic.com", "platform.claude.com"],
        network_prompt: { enabled: false, on_unavailable: "deny" },
      },
      environment: {
        allow_vars: [
          "GIT_CONFIG_*",
          "GIT_AUTHOR_*",
          "GIT_COMMITTER_*",
          "BOARD_RUN",
          "BOARD_TICKET",
        ],
      },
    });
  });

  test("a granted set adds its folders and hosts, as they are on the node", () => {
    const base = profile(["default"]);
    const more = profile(["default", "registries"]);
    expect(more.filesystem.read).toEqual([...base.filesystem.read, "/home/dev/data/list.txt"]);
    expect(more.filesystem.allow).toEqual([...base.filesystem.allow, "/home/dev/.cache/pkg"]);
    expect(more.network.allow_domain).toEqual([
      ...base.network.allow_domain,
      "registry.example.com",
    ]);
    const { global, defaults } = request([]);
    const clones = [{ project: "site", clone: "/srv/site" }];
    const found = pathsToFind(["default", "registries"], { global, defaults, clones }, "claude");
    expect(found.slice(0, 2)).toEqual(["~/data/list.txt", "~/.cache/pkg"]);
    // The closed folders too, since they can be links themselves.
    expect(found).toEqual(
      expect.arrayContaining(["~", "~/.ssh", "~/.herdr-board/worktrees", "~/.zshrc", "/srv/site"]),
    );
  });

  test("readonly: only the scratch folder is writable, and [permissions.default] adds nothing", () => {
    const { git, gitConfig, worktree } = node();
    const global = {
      permissions: { ...permissions, default: { network: ["extra.example.com"], write: ["~/x"] } },
    };
    const made = profile(["readonly"], { global, node: node({ scratch: "/tmp/board-r_1" }) });
    expect(made.filesystem).toEqual({
      read: [git, gitConfig, "/home/dev/.agents/skills/board-bridge", worktree],
      allow: ["/tmp/board-r_1"],
    });
    expect(made.network.allow_domain).not.toContain("extra.example.com");
    expect(problems(["readonly", "registries"])).toContain("gets no other set");
  });

  test("the network list is never empty, which omac reads as every host", () => {
    const opencode = { harness: "opencode", omacHarness: "opencode" } as const;
    for (const model of [undefined, "acme/large", "constructor/x"]) {
      expect(problems(["default"], { ...opencode, model })).toContain("doesn't know the hosts");
      expect(problems(["readonly"], { ...opencode, model })).toContain("doesn't know the hosts");
    }
    // The person names the provider's host in a set of an implementation run.
    expect(
      profile(["default", "registries"], { ...opencode, model: "acme/large" }).network.allow_domain,
    ).toEqual(["registry.example.com"]);
    expect(providerHosts("opencode", "openai/gpt-standard")).toEqual(["api.openai.com"]);
  });

  test("what omac has no exact rule for stops the run", () => {
    expect(problems(["default", "push"])).toContain("push: git_push");
    expect(problems(["default", "secret"])).toContain("secret: secrets team-mail");
    expect(problems(["default", "port"])).toContain("port: network db.example.com:5432");
    expect(unappliedKeys("w", { network: ["*.example.com"] })).toEqual([
      expect.stringContaining("omac opens example.com with it"),
    ]);
    expect(unappliedKeys("w", { network: ["*.example.com", "example.com"] })).toEqual([]);
    expect(unappliedKeys("w", { read: ["/srv/$HOME"] })).toEqual([
      expect.stringContaining("would expand the $"),
    ]);
  });

  test("a set the config lost, or no set at all, stops the run", () => {
    expect(problems(["default", "gone"])).toContain("no longer defines");
    expect(problems(["default", "constructor"])).toContain("no longer defines");
    expect(problems([])).toContain("no permission set");
  });

  test("an entry that is missing, or leads to a closed folder, stops the run", () => {
    const at = (real: string, directory = true) => ({
      node: node({
        paths: new Map([
          ["~/data/list.txt", { real: "/home/dev/data/list.txt", directory: false }],
          ["~/.cache/pkg", { real, directory }],
        ]),
      }),
    });
    const sets = ["default", "registries"];
    expect(problems(sets, { node: node({ paths: new Map() }) })).toContain(
      "write ~/.cache/pkg isn't there",
    );
    expect(problems(sets, at("/home/dev/.cache/pkg", false))).toContain("isn't a folder");
    for (const real of [
      "/home/dev",
      "/home/dev/.ssh",
      "/home/dev/.config",
      "/home/dev/.herdr-board/clones/other",
      node().git,
      `${node().git}/hooks`,
      `${node().worktree}/src`,
    ]) {
      expect(problems(sets, at(real))).toContain("write ~/.cache/pkg leads to");
    }
    expect(problems(sets, at("/srv/a$HOME"))).toContain("would expand the $");
    // A home folder outside the usual places, and another project's own clone.
    const home = "/data/people/dev";
    expect(problems(sets, { node: { ...at(`${home}/.ssh`).node, home } })).toContain(
      "write ~/.cache/pkg leads to",
    );
    expect(
      problems(sets, { ...at("/srv/site"), clones: [{ project: "site", clone: "/srv/site" }] }),
    ).toContain("write ~/.cache/pkg leads to");
  });

  test("a closed folder that is a link is closed where it leads, too", () => {
    const at = (closed: string, to: string, entry: string) => ({
      global: { permissions, worktree_root: "~/wt" },
      node: node({
        paths: new Map([
          ["~/data/list.txt", { real: "/home/dev/data/list.txt", directory: false }],
          ["~/.cache/pkg", { real: entry, directory: true }],
          [closed, { real: to, directory: true }],
        ]),
      }),
    });
    const sets = ["default", "registries"];
    const refused = "write ~/.cache/pkg leads to";
    expect(problems(sets, at("~/wt", "/data/wt", "/data/wt/dash/B"))).toContain(refused);
    expect(problems(sets, at("~/.ssh", "/data/dotfiles/ssh", "/data/dotfiles"))).toContain(refused);
    expect(problems(sets, at("~/.zshrc", "/data/dotfiles/zshrc", "/data/dotfiles"))).toContain(
      refused,
    );
    expect(profile(sets, at("~/wt", "/data/wt", "/data/pkg")).filesystem.allow).toContain(
      "/data/pkg",
    );
  });

  test("the toolchains in the home folder are readable for every run, unless one leads to a closed folder", () => {
    const paths = new Map([
      ["~/go/bin", { real: "/data/go", directory: true, links: ["/home/dev/.claude/go"] }],
      ["~/.bun/bin", { real: "/home/dev/.bun/bin", directory: true }],
      ["~/.cargo/bin", { real: "/home/dev/.ssh", directory: true }],
    ]);
    const { read, allow } = profile(["readonly"], { node: node({ paths }) }).filesystem;
    expect(read).toContain("/home/dev/.bun/bin");
    expect(read).not.toContain("/home/dev/.ssh");
    expect(read).not.toContain("/data/go");
    expect(allow).toEqual([]);
  });

  describe("a link counts only where no run can have made it", () => {
    const pkg = (found: object, more: Partial<OmacProfileRequest> = {}) => ({
      ...more,
      node: node({
        paths: new Map([
          ["~/data/list.txt", { real: "/home/dev/data/list.txt", directory: false }],
          ["~/.cache/pkg", { real: "/home/dev/docs", directory: true, ...found }],
          ["~/.cache", { real: "/data/cache", directory: true }],
        ]),
      }),
    });
    const sets = ["default", "registries"];

    test("a set's own writable folder that became a link stops the run", () => {
      const planted = { links: ["/home/dev/.cache/pkg"] };
      expect(problems(sets, pkg(planted))).toContain("so a run may have made it");
      // Behind a link of the person's: the folder is known by its place.
      const moved = { place: "/data/cache/pkg", links: ["/home/dev/.cache", "/data/cache/pkg"] };
      expect(problems(sets, pkg(moved))).toContain("/data/cache/pkg is a link in a place runs can");
      // The person's own link above it is theirs.
      const above = { place: "/data/cache/pkg", links: ["/home/dev/.cache"] };
      expect(profile(sets, pkg(above)).filesystem.allow).toContain("/home/dev/docs");
    });

    test("so does one inside another set's folder, an agent's own or a worktree", () => {
      const other = { permissions: { ...permissions, cache: { write: ["~/.cache"] } } };
      const inside = { links: ["/data/cache/pkg"] };
      expect(problems(sets, pkg(inside, { global: other }))).toContain("the set cache's ~/.cache");
      const accounts = {
        work: { provider: "a", kind: "subscription", harness: "claude" },
      } as const;
      const env = { CLAUDE_CONFIG_DIR: "~/.claude-work" };
      const global = { permissions, accounts: { work: { ...accounts.work, env } } };
      for (const link of [
        "/home/dev/.claude/x",
        "/home/dev/.config/opencode/x",
        "/home/dev/.claude-work/x",
        "/home/dev/.herdr-board/worktrees/dash/DASH-2/x",
        "/private/var/folders/ab/x",
      ]) {
        expect(problems(sets, pkg({ links: [link] }, { global }))).toContain(`${link} is a link`);
      }
    });
  });

  describe("the folders of the granted skills", () => {
    const own = "/home/dev/.claude/skills/board-bridge";
    const registered = (real: string, links: string[] = [], paths = new Map()) => ({
      node: node({
        paths,
        skillFolders: [
          { skill: "board-bridge", path: own, found: { real, directory: true, links } },
        ],
      }),
    });
    const reads = (more: Partial<OmacProfileRequest>) =>
      profile(["default"], more).filesystem.read.slice(2, 3);

    test("one outside the agents' own is opened, one in there is omac's to open", () => {
      expect(reads(registered("/opt/skills/board-bridge"))).toEqual(["/opt/skills/board-bridge"]);
      expect(profile(["default"], registered(own)).filesystem.read).not.toContain(own);
    });

    test("a link in the agents' own leads only to the skill's folder in ~/.agents/skills", () => {
      const { paths } = node();
      const real = "/home/dev/.agents/skills/board-bridge";
      expect(reads(registered(real, [own], new Map(paths)))).toEqual([real]);
      expect(problems(["default"], registered("/home/dev/docs", [own]))).toContain(
        "so a run may have made it",
      );
    });

    test("none is a closed folder, or holds one", () => {
      for (const real of ["/home/dev", "/home/dev/.ssh", "/home/dev/.config/herdr-board"]) {
        expect(problems(["default"], registered(real))).toContain("which no set may open");
      }
      const base = new Map([
        ["~/.agents/skills/board-bridge", { real: "/home/dev/.ssh", directory: true }],
      ]);
      expect(profile(["default"], { node: node({ paths: base }) }).filesystem.read).not.toContain(
        "/home/dev/.ssh",
      );
    });

    test("skills the worktree registers stop the run", () => {
      expect(problems(["default"], { node: node({ worktreeSkills: true }) })).toContain(
        "the worktree registers skills",
      );
    });
  });

  test("the node's skills are exactly the granted ones", () => {
    expect(problems(["default", "mail"])).toContain("the skill mail isn't registered");
    expect(problems(["default"], { node: node({ skills: [] }) })).toContain(
      "the skill board-bridge isn't registered",
    );
    const both = { node: node({ skills: ["board-bridge", "mail"] }) };
    expect(profile(["default", "mail"], both).meta.name).toBe("board-r_1");
    expect(problems(["default"], both)).toContain("also give the run the skill mail");
  });
});
