import { describe, expect, test } from "bun:test";
import { SETTINGS } from "@herdr-board/core";
import { ApiFailure } from "./api.ts";
import {
  accountFields,
  confirmationText,
  fieldGroups,
  nodeFields,
  permissionFields,
  profileFields,
  sourceOf,
  sourceText,
  tierFields,
  writeRefusal,
} from "./settings-form.ts";

describe("the forms from the schema", () => {
  test("the global settings by section, profiles and nodes apart", () => {
    const groups = fieldGroups(SETTINGS, "global");
    expect(groups.map((g) => g.title)).toEqual([
      "Engine",
      "Project chat",
      "Review",
      "Inbox weights",
    ]);
    const engine = groups[0]?.fields.map((f) => f.setting) ?? [];
    expect(engine).toContain("max_agents");
    expect(engine).toContain("bind");
    expect(engine).not.toContain("slug");
    expect(profileFields(SETTINGS, "global").map((f) => f.setting)).toContain(
      "agents.<name>.sandbox",
    );
    expect(nodeFields(SETTINGS, "global").map((f) => f.setting)).toContain("nodes.<name>.roles");
    expect(permissionFields(SETTINGS).map((f) => f.setting)).toContain(
      "permissions.<name>.network",
    );
  });

  test("a project's settings, with [integrate], [review] and its clones", () => {
    const groups = fieldGroups(SETTINGS, "project");
    expect(groups.map((g) => g.title)).toEqual([
      "Project",
      "Review",
      "Integrate",
      "Cleanup",
      "Placement",
      "Issue sync",
      "Permissions",
    ]);
    expect(groups[0]?.fields.map((f) => f.setting)).toContain("key_prefix");
    expect(groups[0]?.fields.map((f) => f.setting)).not.toContain("bind");
    expect(nodeFields(SETTINGS, "project").map((f) => f.setting)).toEqual(["nodes.<name>.clone"]);
  });

  test("the account pool's stand in the Accounts section (§7.11)", () => {
    expect(accountFields(SETTINGS).map((f) => f.setting)).toContain("accounts.<name>.env");
    expect(tierFields(SETTINGS, "light").map((f) => f.setting)).toEqual([
      "tiers.light.<name>.model",
      "tiers.light.<name>.effort",
    ]);
  });

  test("a setting the engine gains shows up in its own section", () => {
    const groups = fieldGroups(
      [
        ...SETTINGS,
        {
          setting: "telemetry.level",
          file: "global",
          type: "string",
          default: null,
          takes_effect: "now",
          editable: true,
          elevated: false,
        },
      ],
      "global",
    );
    expect(groups.at(-1)).toMatchObject({ title: "[telemetry]" });
  });
});

test("where a value comes from; a profile's parts from the profile", () => {
  const sources = { max_agents: "global", "agents.reviewer": "builtin" } as const;
  expect(sourceOf(sources, "max_agents")).toBe("global");
  expect(sourceOf(sources, "agents.reviewer.argv")).toBe("builtin");
  expect(sourceOf(sources, "review.human")).toBeUndefined();
  // An account's env is one setting; its variables have the sources.
  expect(sourceOf({ "accounts.company.env.A": "global" }, "accounts.company.env")).toBe("global");
  expect(sourceText("project")).toBe("project.toml");
  expect(sourceText(undefined)).toBe("built-in");
});

describe("writeRefusal", () => {
  test("problems by field, a conflict, a confirmation, a node in use", () => {
    expect(
      writeRefusal(
        new ApiFailure(400, "invalid_settings", "Invalid.", {
          problems: [{ field: "max_agents", message: "must be positive" }],
        }),
      ),
    ).toEqual({
      kind: "problems",
      message: "Invalid.",
      problems: [{ field: "max_agents", message: "must be positive" }],
    });
    expect(
      writeRefusal(
        new ApiFailure(409, "settings_conflict", "Changed.", {
          version: "v2",
          settings: { max_agents: 4 },
        }),
      ),
    ).toEqual({ kind: "conflict", version: "v2", settings: { max_agents: 4 } });
    expect(
      writeRefusal(
        new ApiFailure(409, "confirmation_required", "Confirm.", {
          settings: ["allow_public_bind"],
        }),
      ),
    ).toEqual({ kind: "confirm", settings: ["allow_public_bind"] });
    const inUse = writeRefusal(
      new ApiFailure(409, "node_in_use", "In use.", {
        node: "gpu-box",
        runs: ["r1"],
        projects: ["dash"],
      }),
    );
    expect(inUse).toMatchObject({ kind: "problems", problems: [{ field: "nodes.gpu-box" }] });
    expect(JSON.stringify(inUse)).toContain("1 unfinished run");
    expect(writeRefusal(new ApiFailure(409, "invalid_file", "config.toml is invalid."))).toEqual({
      kind: "message",
      message:
        "config.toml is invalid. Fix the file by hand first; the board reads it again by itself.",
    });
  });

  test("what an elevated setting allows", () => {
    expect(confirmationText("allow_public_bind")).toContain("beyond the private network");
    expect(confirmationText("agents.yolo.sandbox")).toContain("profile yolo");
    expect(
      confirmationText(
        "permissions.mail",
        { network: ["mail.example.com"], secrets: ["MAIL"], git_push: true },
        ["dash", "gateway"],
      ),
    ).toBe(
      "The permission set mail adds network: mail.example.com; secrets: MAIL; pushes to the project's remote. Pre-approved by: dash and gateway, whose tickets get it without sign-off.",
    );
    expect(confirmationText("permissions.mail", undefined, [])).toBe(
      "The permission set mail is removed: no ticket can ask for it any more.",
    );
    expect(confirmationText("permissions.default", { read: ["/opt/x"] })).toContain(
      "Every implementation run gets it.",
    );
    expect(confirmationText("permissions.approved", ["mail"])).toBe(
      "This project's tickets get mail without sign-off, whoever asks, agents included.",
    );
    expect(confirmationText("permissions.approved", undefined)).toContain("needs your sign-off");
  });
});
