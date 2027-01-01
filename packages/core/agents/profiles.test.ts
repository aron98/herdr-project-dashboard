import { describe, expect, test } from "bun:test";
import { GlobalConfigSchema, ProjectConfigSchema } from "../model/index.ts";
import { BUILTIN_AGENT_PROFILES, profileNames, promptRef, resolveProfile } from "./profiles.ts";

const global = GlobalConfigSchema.parse({
  agents: {
    implementer: {
      argv: ["claude"],
      model: "claude-opus-5-5",
      effort: "high",
      prompt: "prompts/implement.md",
    },
    reviewer: { argv: ["claude", "--model", "claude-sonnet-5-5"], task: "send" },
    fixer: { argv: ["claude"], sandbox: "omac" },
  },
});

const project = ProjectConfigSchema.parse({
  name: "Dashboard",
  key_prefix: "DASH",
  repo: "git@example.com:example/dash.git",
  agents: {
    reviewer: { argv: ["opencode"], model: "anthropic/claude-sonnet-4-5", sandbox: "omac" },
  },
});

describe("resolveProfile", () => {
  test("built-in defaults when no config defines the profile", () => {
    expect(resolveProfile("planner", undefined)).toEqual({
      name: "planner",
      argv: ["claude"],
      task: "argv",
      sandbox: "none",
      prompt: "builtin:plan",
      source: "builtin",
    });
    for (const name of ["implementer", "reviewer", "planner", "chat"]) {
      expect(resolveProfile(name, {}, { agents: {} })?.source).toBe("builtin");
    }
  });

  test("the global config replaces a built-in profile as a whole", () => {
    expect(resolveProfile("implementer", global)).toEqual({
      name: "implementer",
      argv: ["claude"],
      task: "argv",
      sandbox: "none",
      prompt: "prompts/implement.md",
      source: "global",
      model: "claude-opus-5-5",
      effort: "high",
    });
    // The global reviewer names no prompt: it doesn't inherit builtin:review.
    expect(resolveProfile("reviewer", global)?.prompt).toBeUndefined();
  });

  test("a project's profile replaces the global one as a whole, not field by field", () => {
    expect(resolveProfile("reviewer", global, project)).toEqual({
      name: "reviewer",
      argv: ["opencode"],
      // Not the global profile's `send` by merging: omac profiles default to send.
      task: "send",
      sandbox: "omac",
      prompt: undefined,
      source: "project",
      model: "anthropic/claude-sonnet-4-5",
    });
    // Profiles the project doesn't define come from the lower layers.
    expect(resolveProfile("implementer", global, project)?.source).toBe("global");
    expect(resolveProfile("planner", global, project)?.source).toBe("builtin");
  });

  test("an omac profile gets its task typed in; others as an argument", () => {
    expect(resolveProfile("fixer", global)?.task).toBe("send");
    expect(resolveProfile("implementer", global)?.task).toBe("argv");
  });

  test("an unknown profile is undefined, also for names on Object's prototype", () => {
    expect(resolveProfile("nobody", global, project)).toBeUndefined();
    expect(resolveProfile("constructor", global, project)).toBeUndefined();
    expect(resolveProfile("toString", undefined)).toBeUndefined();
  });

  test("returns a copy of argv", () => {
    const resolved = resolveProfile("implementer", undefined);
    resolved?.argv.push("--oops");
    expect(BUILTIN_AGENT_PROFILES.implementer?.argv).toEqual(["claude"]);
  });
});

test("profileNames lists every layer's profiles once", () => {
  expect(profileNames(global, project)).toEqual([
    "chat",
    "fixer",
    "implementer",
    "planner",
    "reviewer",
  ]);
  expect(profileNames(undefined)).toEqual(["chat", "implementer", "planner", "reviewer"]);
});

test("promptRef falls back to the built-in template of the run's kind", () => {
  expect(promptRef({ prompt: "mine.md" }, "review")).toBe("mine.md");
  expect(promptRef({ prompt: undefined }, "implement")).toBe("builtin:implement");
  expect(promptRef({ prompt: undefined }, "review")).toBe("builtin:review");
  expect(promptRef({ prompt: undefined }, "plan")).toBe("builtin:plan");
});
