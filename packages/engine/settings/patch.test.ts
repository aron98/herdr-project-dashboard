import { describe, expect, test } from "bun:test";
import {
  applySettingsPatch,
  newProblems,
  readSettingsRequest,
  settingsVersion,
  unifiedDiff,
} from "./patch.ts";

describe("applySettingsPatch", () => {
  test("merges settings, and replaces a profile or a global node as a whole", () => {
    const current = {
      max_agents: 3,
      review: { human: "risk", max_rounds: 2 },
      agents: { implementer: { argv: ["claude"], prompt: "builtin:implement" } },
      nodes: { self: { roles: ["control", "worker"], max_agents: 2 } },
    };
    const next = applySettingsPatch("global", current, {
      max_agents: null,
      review: { human: "never" },
      agents: { implementer: { argv: ["opencode"] } },
      nodes: { self: { roles: ["control"] } },
    });
    expect(next).toEqual({
      review: { human: "never", max_rounds: 2 },
      agents: { implementer: { argv: ["opencode"] } },
      nodes: { self: { roles: ["control"] } },
    });
    // A project's node entry (its clone) merges.
    const project = applySettingsPatch(
      "project",
      { nodes: { self: { clone: "~/a" } } },
      { nodes: { self: { clone: "~/b" } } },
    );
    expect(project).toEqual({ nodes: { self: { clone: "~/b" } } });
  });
});

describe("readSettingsRequest", () => {
  test("reads the body, or a bare merge patch where allowed", () => {
    expect(readSettingsRequest({ patch: { a: 1 }, version: "v", confirm: ["x"] }, false)).toEqual({
      patch: { a: 1 },
      version: "v",
      confirm: ["x"],
      dryRun: false,
    });
    expect(readSettingsRequest({ name: "x" }, true)).toEqual({
      patch: { name: "x" },
      version: undefined,
      confirm: [],
      dryRun: false,
    });
    expect(() => readSettingsRequest({ name: "x" }, false)).toThrow();
    expect(() => readSettingsRequest({ patch: {}, version: null, extra: 1 }, false)).toThrow();
  });
});

describe("settingsVersion", () => {
  test("hashes the text; no file is null", () => {
    expect(settingsVersion(null)).toBeNull();
    expect(settingsVersion("a = 1\n")).toMatch(/^[0-9a-f]{64}$/);
    expect(settingsVersion("a = 1\n")).not.toBe(settingsVersion("a = 2\n"));
  });
});

describe("unifiedDiff", () => {
  test("shows each change with three lines of context", () => {
    const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j"].join("\n");
    const after = before.replace("b", "B").replace("j", "J");
    expect(unifiedDiff(`${before}\n`, `${after}\n`, "x.toml")).toBe(
      [
        "--- a/x.toml",
        "+++ b/x.toml",
        "@@ -1,5 +1,5 @@",
        " a",
        "-b",
        "+B",
        " c",
        " d",
        " e",
        "@@ -7,4 +7,4 @@",
        " g",
        " h",
        " i",
        "-j",
        "+J",
        "",
      ].join("\n"),
    );
    expect(unifiedDiff("a\n", "a\n", "x")).toBe("");
    expect(unifiedDiff("", "a = 1\n", "x")).toBe("--- a/x\n+++ b/x\n@@ -0,0 +1,1 @@\n+a = 1\n");
  });
});

describe("newProblems", () => {
  test("answers only the problems a change introduces", () => {
    const old = { message: "project a: unknown agent profile x" };
    const fresh = { message: "project b: unknown agent profile y" };
    expect(newProblems([old], [old])).toEqual([]);
    expect(newProblems([old], [old, fresh])).toEqual([fresh]);
    expect(newProblems([], [{ field: "f", message: "m" }])).toEqual([{ field: "f", message: "m" }]);
    expect(newProblems([{ message: "m" }], [{ field: "f", message: "m" }])).toEqual([
      { field: "f", message: "m" },
    ]);
  });
});
