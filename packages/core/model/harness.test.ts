import { describe, expect, test } from "bun:test";
import { AgentProfileSchema } from "./config.ts";
import { type HarnessProfile, harnessOf, profileProblems } from "./harness.ts";

function problems(profile: HarnessProfile): string[] {
  return profileProblems(profile).map((p) => `${p.path}: ${p.message}`);
}

describe("harnessOf", () => {
  test("goes by the command's base name", () => {
    expect(harnessOf("claude")).toBe("claude");
    expect(harnessOf("/usr/local/bin/claude")).toBe("claude");
    expect(harnessOf("opencode")).toBe("opencode");
    expect(harnessOf("claude-wrapper")).toBeUndefined();
    expect(harnessOf("pi")).toBeUndefined();
  });
});

describe("profile rules (§7.9, §12.1)", () => {
  test.each<[string, HarnessProfile]>([
    ["a plain claude profile", { argv: ["claude"] }],
    ["any command without model or effort", { argv: ["pi", "--fast"] }],
    [
      "claude with a model and an effort",
      { argv: ["claude"], model: "claude-opus-5-5", effort: "max" },
    ],
    ["claude by its path", { argv: ["/usr/local/bin/claude", "-c"], model: "opus" }],
    ["claude with its own flags in argv", { argv: ["claude", "--model", "opus", "--effort=high"] }],
    ["an omac claude profile", { argv: ["claude"], sandbox: "omac", model: "opus", effort: "low" }],
    ["an omac OpenCode profile", { argv: ["opencode"], sandbox: "omac" }],
    [
      "OpenCode with a model and an effort",
      {
        argv: ["opencode"],
        sandbox: "omac",
        model: "anthropic/claude-sonnet-4-5",
        effort: "minimal",
      },
    ],
    [
      "OpenCode with a #variant",
      { argv: ["opencode"], sandbox: "omac", model: "openai/gpt-5.1@2026:x#high-1" },
    ],
  ])("accepts %s", (_, profile) => {
    expect(problems(profile)).toEqual([]);
    expect(AgentProfileSchema.safeParse(profile).success).toBe(true);
  });

  test.each<[string, HarnessProfile, string]>([
    [
      "an omac profile that isn't a harness",
      { argv: ["pi"], sandbox: "omac" },
      "argv: an omac profile's argv",
    ],
    [
      "an omac profile with extra arguments",
      { argv: ["claude", "--model", "opus"], sandbox: "omac" },
      "argv: an omac profile's argv names the harness and nothing else",
    ],
    [
      "an omac harness by its path",
      { argv: ["/usr/bin/claude"], sandbox: "omac" },
      "argv: an omac profile",
    ],
    [
      "a model for another command",
      { argv: ["pi"], model: "x" },
      "model: model needs a claude command",
    ],
    [
      "an effort for another command",
      { argv: ["pi"], effort: "high" },
      "effort: effort needs a claude command",
    ],
    [
      "a model for OpenCode without a sandbox",
      { argv: ["opencode"], model: "anthropic/x" },
      "OpenCode's interactive interface has no --model",
    ],
    [
      "model and --model in argv",
      { argv: ["claude", "--model", "opus"], model: "sonnet" },
      "model: model is set and argv has --model too",
    ],
    [
      "effort and --effort= in argv",
      { argv: ["claude", "--effort=low"], effort: "high" },
      "effort: effort is set and argv has --effort too",
    ],
    [
      "a model with a space",
      { argv: ["claude"], model: "opus 4" },
      "isn't a model name omac-herdr takes",
    ],
    ["a model like a flag", { argv: ["claude"], model: "-x" }, "isn't a model name"],
    ["Claude Code's [1m] suffix", { argv: ["claude"], model: "opus[1m]" }, "isn't a model name"],
    [
      "a model of 129 characters",
      { argv: ["claude"], model: "a".repeat(129) },
      "isn't a model name",
    ],
    [
      "a bad variant",
      { argv: ["opencode"], sandbox: "omac", model: "a/b#-x" },
      "isn't a model name",
    ],
    [
      "a #variant for Claude Code",
      { argv: ["claude"], model: "opus#high" },
      "Claude Code takes no #variant",
    ],
    [
      "OpenCode without a provider",
      { argv: ["opencode"], sandbox: "omac", model: "sonnet" },
      "OpenCode needs provider/model",
    ],
    [
      "OpenCode with an empty model",
      { argv: ["opencode"], sandbox: "omac", model: "anthropic/" },
      "provider/model",
    ],
    [
      "OpenCode with a // model",
      { argv: ["opencode"], sandbox: "omac", model: "a//b" },
      "provider/model",
    ],
    [
      "an effort Claude Code lacks",
      { argv: ["claude"], effort: "minimal" },
      "Claude Code takes the effort low, medium",
    ],
    [
      "an unknown effort",
      { argv: ["opencode"], sandbox: "omac", model: "a/b", effort: "huge" },
      "OpenCode takes the effort none",
    ],
    [
      "OpenCode effort without a model",
      { argv: ["opencode"], sandbox: "omac", effort: "high" },
      "needs model",
    ],
    [
      "an effort and a #variant",
      { argv: ["opencode"], sandbox: "omac", model: "a/b#low", effort: "high" },
      "not both",
    ],
  ])("rejects %s", (_, profile, message) => {
    expect(problems(profile).join("\n")).toContain(message);
    const parsed = AgentProfileSchema.safeParse(profile);
    expect(parsed.success).toBe(false);
    expect(JSON.stringify(parsed.error?.issues)).toContain(message.replace(/^\w+: /, ""));
  });

  test("a profile that is valid stays valid when its sandbox changes", () => {
    const profile = { argv: ["claude"], model: "claude-opus-5-5", effort: "xhigh" };
    expect(problems(profile)).toEqual([]);
    expect(problems({ ...profile, sandbox: "omac" })).toEqual([]);
  });
});
