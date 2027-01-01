import { describe, expect, test } from "bun:test";
import { launcherProblems } from "./omac-launcher.ts";

const OWN = [
  ...["{{self}}", "sandbox", "run", "--profile", "default"],
  ...["--allow-file", "{{socket}}", "--open-port", "{{tcp_port}}"],
  ...["--", "{{inner_cmd}}", "{{inner_args}}"],
];
const config = (command: unknown, more: object = {}, name = "mine") =>
  JSON.stringify({
    sandbox: { default_profile: name, profiles: { [name]: { command, ...more } } },
  });
const problems = (text: string) => launcherProblems(text, "claude");
/** omac's own command with `flags` before the `--`. */
const having = (...flags: string[]) => [...OWN.slice(0, 5), ...flags, ...OWN.slice(5)];

describe("the launch command in omac's config", () => {
  test.each([
    ["no config", ""],
    ["only other settings", "facade:\n  idle_timeout_secs: 300\ndata:\n  scope: global\n"],
    ["omac's own sandbox by name", "sandbox:\n  default_profile: builtin\n  profiles: {}\n"],
    ["omac's own command", config(OWN)],
    ["the profile inline", config(["{{self}}", "sandbox", "run", "--profile=a", ...OWN.slice(5)])],
    ["what older omacs had", config(having("{{tmpdir_flags}}", "{{per_skill_env_flags}}"))],
    ["the harness itself", config(OWN, { inner_cmd: ["claude"] })],
    [
      "variables for the program",
      config([...OWN.slice(0, -2), "/usr/bin/env", "A=1", "B=a b", ...OWN.slice(-2)]),
    ],
    [
      "a wide command that isn't the default",
      JSON.stringify({ sandbox: { profiles: { wide: { command: having("--allow", "/") } } } }),
    ],
  ])("%s is fine", (_, text) => {
    expect(problems(text)).toEqual([]);
  });

  test.each([
    ["--allow", ["--allow", "~/work"]],
    ["--allow=~/work", ["--allow=~/work"]],
    ["--open-port", ["--open-port", "3000"]],
    ["--allow-file", ["--allow-file", "/var/run/docker.sock"]],
    ["--allow-domain", ["--allow-domain", "example.com"]],
    ["{{socket_dir}}", ["{{socket_dir}}"]],
  ])("%s widens every run", (flag, flags) => {
    expect(problems(config(having(...flags)))).toEqual([
      expect.stringContaining(`sandbox.profiles.mine.command has ${flag}, which omac would apply`),
    ]);
  });

  test("so does one that changes omac's own sandbox, by its name or by a merge", () => {
    expect(problems(config(having("--allow", "/"), {}, "builtin"))[0]).toContain("has --allow");
    const merged = `base: &b\n  command: ${JSON.stringify(having("--allow", "/"))}\nsandbox:\n  default_profile: m\n  profiles:\n    m:\n      <<: *b\n`;
    expect(problems(merged)[0]).toContain("has --allow");
  });

  test.each([
    ["another sandbox", config(["box", "--", "{{inner_cmd}}"]), "doesn't start omac's own sandbox"],
    ["no command", config(undefined), "doesn't start omac's own sandbox"],
    ["no end of the flags", config(OWN.slice(0, 9)), "has no --"],
    ["a wrapper", config([...OWN.slice(0, -2), "sh", ...OWN.slice(-2)]), "starts something other"],
    ["an env option", config([...OWN.slice(0, -2), "env", "-S", "x"]), "starts something other"],
    ["another program", config(OWN, { inner_cmd: ["/opt/claude"] }), "another program than claude"],
    ["an unsandboxed one", "sandbox:\n  default_profile: no-sandbox-debug\n", "isn't omac's own"],
    ["data of its own", "data:\n  scope: workdir\n", "data.scope = workdir"],
    ["text that isn't YAML", "sandbox: [", "can't be read"],
    ["a setting given twice", "sandbox: {}\nsandbox: {}\n", "can't be read"],
  ])("%s is refused", (_, text, why) => {
    expect(problems(text).join("\n")).toContain(why);
  });
});
