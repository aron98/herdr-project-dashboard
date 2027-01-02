import { describe, expect, test } from "bun:test";
import { effectiveGlobal, effectiveProject, SETTINGS } from "./index.ts";
import {
  type SectionId,
  type SettingInfo,
  sectionMatches,
  sectionState,
  settingKey,
  settingMatches,
  settingName,
  settingSections,
} from "./layout.ts";
import { SETTING_TEXTS } from "./texts.ts";

const info = (setting: string) => SETTINGS.find((s) => s.setting === setting) as SettingInfo;

describe("names and explanations", () => {
  test("every setting has a plain name and an explanation", () => {
    for (const { setting, name, help } of SETTINGS) {
      if (!name?.trim() || !help?.trim()) throw new Error(`${setting} has no name or explanation`);
      // A name in words, not the key, and a sentence.
      expect(name).not.toMatch(/_/);
      expect(name).toMatch(/^[A-Z]/);
      expect(help).toMatch(/\.$/);
    }
  });

  test("a time says how it is written", () => {
    for (const { setting, type, help } of SETTINGS) {
      if (type === "duration")
        expect([setting, help]).toEqual([setting, expect.stringMatching(/\d+[smhd]\b/)]);
    }
  });

  test("each choice of a setting is explained by its value", () => {
    for (const { setting, type, values, help } of SETTINGS) {
      // `sync.forge` has one value.
      if (!type.startsWith("enum") || (values ?? []).length < 2) continue;
      for (const value of values ?? []) {
        expect([setting, help]).toEqual([
          setting,
          expect.stringMatching(new RegExp(`\\b${value}\\b`)),
        ]);
      }
    }
  });

  test("there are no texts for settings that don't exist", () => {
    const known = SETTINGS.map((s) => s.setting).sort();
    expect(Object.keys(SETTING_TEXTS).sort()).toEqual(known);
  });

  test("a setting beside others of its kind names its provider or node", () => {
    expect(settingName(info("tiers.light.<name>.model"), "tiers.light.openai.model")).toBe(
      "Model for openai",
    );
    expect(settingName(info("nodes.<name>.clone"), "nodes.gpu-box.clone")).toBe(
      "Folder of the code on gpu-box",
    );
    expect(settingName(info("stop_grace"), "stop_grace")).toBe("Wait for a quiet agent");
    // An engine from before the names: the key stands in.
    const { name: _name, help: _help, ...old } = info("review.human");
    expect(settingName(old, "review.human")).toBe("review.human");
  });

  test("a key is as the file has it, in its table", () => {
    expect(settingKey("review.human")).toBe("review.human");
    expect(settingKey("agents.coder.argv")).toBe("argv");
    expect(settingKey("permissions.approved")).toBe("permissions.approved");
    expect(settingKey("tiers.light.openai.model")).toBe("openai.model");
  });
});

describe("the sections", () => {
  const titles = (file: "global" | "project") =>
    settingSections(SETTINGS, file).map((section) => section.title);
  const groups = (file: "global" | "project") =>
    settingSections(SETTINGS, file)
      .at(-1)
      ?.groups?.map((g) => [g.title, g.settings.map((s) => s.setting)] as const);

  test("stand in the order of need, Advanced last", () => {
    expect(titles("global")).toEqual([
      "Agents",
      "Accounts",
      "Nodes",
      "Review",
      "Limits and times",
      "GitHub",
      "Permissions",
      "Project chat",
      "Advanced",
    ]);
    expect(titles("project")).toEqual([
      "Project",
      "Agents",
      "Nodes",
      "Review",
      "Limits and times",
      "Merging",
      "Issue sync",
      "Permissions",
      "Advanced",
    ]);
  });

  test("hold every setting of their file once", () => {
    for (const file of ["global", "project"] as const) {
      const placed = settingSections(SETTINGS, file).flatMap((s) =>
        s.settings.map((i) => i.setting),
      );
      const all = SETTINGS.filter((i) => i.file === file || i.file === "both")
        .map((i) => i.setting)
        .filter((s) => !s.endsWith("<name>"));
      expect(placed.sort()).toEqual(all.sort());
    }
  });

  test("each says what it is for", () => {
    for (const file of ["global", "project"] as const) {
      for (const section of settingSections(SETTINGS, file)) expect(section.intro).toMatch(/\.$/);
    }
  });

  test("Advanced holds the addresses, the inbox weights and what can only change in the file", () => {
    const global = groups("global") ?? [];
    expect(global.map(([title]) => title)).toEqual([
      "Addresses",
      "History",
      "Inbox weights",
      "Only in the file",
    ]);
    expect(global.at(-1)?.[1]).toEqual(
      SETTINGS.filter((s) => s.file === "global" && !s.editable).map((s) => s.setting),
    );
    expect(groups("project")).toEqual([
      ["Clean-up", ["keep_worktrees", "cleanup.terminals"]],
      ["Only in the file", ["slug", "key_prefix"]],
    ]);
  });

  test("a setting the engine gains shows up, under Advanced", () => {
    const gained: SettingInfo = {
      setting: "telemetry.level",
      file: "global",
      type: "string",
      default: null,
      takes_effect: "now",
      editable: true,
      elevated: false,
    };
    const advanced = settingSections([...SETTINGS, gained], "global").at(-1);
    expect(advanced?.groups?.find((g) => g.title === "Other")?.settings).toEqual([gained]);
  });

  test("a section an engine knows no setting of is left out", () => {
    const old = SETTINGS.filter((s) => !s.setting.startsWith("github."));
    expect(settingSections(old, "global").map((s) => s.id)).not.toContain("github");
  });
});

describe("the search", () => {
  test("finds each word in the name, the explanation or the key", () => {
    const grace = info("stop_grace");
    for (const query of ["stop_grace", "quiet", "Idle STOPPED", "wait agent"]) {
      expect(settingMatches(grace, "stop_grace", query)).toBe(true);
    }
    expect(settingMatches(grace, "stop_grace", "quiet reviewer")).toBe(false);
  });

  test("a section is found by its tables' entries, and without any", () => {
    const section = (id: string) =>
      settingSections(SETTINGS, "global").find((s) => s.id === id) as ReturnType<
        typeof settingSections
      >[number];
    const nodes = { nodes: { "gpu-box": { roles: ["worker"] } } };
    expect(sectionMatches(section("nodes"), "gpu-box", nodes)).toBe(true);
    expect(sectionMatches(section("nodes"), "gpu-box", {})).toBe(false);
    expect(sectionMatches(section("nodes"), "gpu-box", {}, { nodes: ["gpu-box"] })).toBe(true);
    expect(sectionMatches(section("accounts"), "subscription", {})).toBe(true);
    expect(sectionMatches(section("review"), "subscription", {})).toBe(false);
  });
});

describe("what follows from the current state", () => {
  const global = (config: Parameters<typeof effectiveGlobal>[0], id: SectionId) =>
    sectionState("global", id, effectiveGlobal(config).effective);
  const account = { provider: "anthropic", kind: "subscription", harness: "claude" } as const;

  test("without any settings of one's own", () => {
    expect(global({}, "accounts")).toBe("No accounts: every agent uses the login of its worker.");
    expect(global({}, "profiles")).toBe(
      "No agent runs in a sandbox: they can do all that the worker's user can.",
    );
    expect(global({}, "nodes")).toBe("One worker, the engine's own machine: all agents run there.");
    expect(global({}, "review")).toContain("except low-risk ones");
    expect(global({}, "limits")).toBe(
      "Each project runs at most 3 agents and 2 reviewers at the same time.",
    );
    expect(global({}, "github")).toContain("No GitHub App");
    expect(global({}, "permissions")).toContain("No sets");
    expect(global({}, "chat")).toBe(
      "A chat ends after 30m without a message and is deleted 30d after its last one.",
    );
    expect(global({}, "advanced")).toBeNull();
  });

  test("of several accounts, workers and sets", () => {
    expect(
      global({ accounts: { a: account, b: account }, pool: { order: ["b", "a"] } }, "accounts"),
    ).toBe("Agents use b first, then a.");
    expect(global({ accounts: { a: account }, pool: { order: ["a"] } }, "accounts")).toContain(
      "Every agent uses a,",
    );
    expect(
      global(
        {
          default_node: "gpu-box",
          nodes: {
            homelab: { roles: ["control"] },
            "gpu-box": { roles: ["worker"] },
            server: { roles: ["worker"] },
          },
        },
        "nodes",
      ),
    ).toBe("Agents run on gpu-box and server. Work goes to gpu-box first.");
    const sandboxed = { argv: ["claude"], sandbox: "omac" as const };
    expect(
      global(
        { agents: { implementer: sandboxed, reviewer: sandboxed, planner: sandboxed } },
        "profiles",
      ),
    ).toBe("chat runs without a sandbox: it can do all that the worker's user can.");
    expect(global({ github: { app_id: 7, private_key_file: "~/k" } }, "github")).toBe(
      "The board acts as the GitHub App 7.",
    );
    expect(global({ permissions: { mail: {}, default: {} } }, "permissions")).toBe(
      "Tickets can ask for mail.",
    );
    expect(global({ max_agents: 1, max_reviewers: 1 }, "limits")).toContain(
      "1 agent and 1 reviewer",
    );
  });

  test("of a project", () => {
    const project = (id: SectionId, more = {}) =>
      sectionState(
        "project",
        id,
        effectiveProject({}, { name: "Dash", key_prefix: "DASH", repo: "r", ...more }).effective,
      );
    expect(project("project")).toBe(
      "Its tickets are DASH-1, DASH-2 and so on, and start from the repository's default branch.",
    );
    expect(project("nodes")).toContain("the engine's own machine");
    expect(project("integrate")).toContain("pull request");
    expect(project("sync")).toContain("Not linked");
    expect(project("sync", { sync: { repo: "example/app" } })).toBe(
      "Linked to the issues of example/app.",
    );
    expect(project("permissions")).toContain("needs your sign-off");
    expect(project("permissions", { permissions: { approved: ["a", "b"] } })).toBe(
      "Its tickets get a and b without your sign-off.",
    );
  });

  test("settings a view doesn't have yet say nothing, or that there are none", () => {
    for (const file of ["global", "project"] as const) {
      for (const { id } of settingSections(SETTINGS, file)) {
        expect(() => sectionState(file, id, undefined)).not.toThrow();
      }
    }
  });
});
